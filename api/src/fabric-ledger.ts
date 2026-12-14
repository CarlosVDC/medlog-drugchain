import { Client, credentials } from '@grpc/grpc-js';
import { connect, hash, signers, type Contract, type Gateway, type Proposal } from '@hyperledger/fabric-gateway';
import { createPrivateKey, X509Certificate } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { AppConfig } from './config.js';
import { blockNumberFromBlock } from './block-number.js';
import type { CatalogLedger, CommittedOperation, PreparedWrite } from './catalog-service.js';
import type { EventLedger, EventQueryMethod, RecordEventArguments, RecordEventTransient } from './event-service.js';
import type { CatalogInput, Pagination, ResourceType } from './validation.js';

// Prazo do rastreio (TraceEvent): uma consulta rica por nó; o processo de compra passa de 30 s.
const TRACE_DEADLINE_MS = 120_000;

const names = { medication: { create: 'RegisterMedication', get: 'GetMedication' }, unit: { create: 'RegisterUnit', get: 'GetUnit' } } as const;

export class FabricLedger implements CatalogLedger, EventLedger {
  private readonly connections = new Map<string, { gateway: Gateway; contract: Contract; qscc: Contract }>();
  private readonly clients = new Map<string, Client>();
  // Guarda o canal e o prazo de confirmação.
  private constructor(private readonly commitTimeoutMs: number, private readonly channelName: string) {}

  // Conecta o operador ao contrato pelo Gateway.
  static async connect(config: AppConfig, commitTimeoutMs = 30_000): Promise<FabricLedger> {
    if (!Number.isInteger(commitTimeoutMs) || commitTimeoutMs < 1 || commitTimeoutMs > 60_000) throw new Error('Deadline de commit inválido.');
    const ledger = new FabricLedger(commitTimeoutMs, config.channelName);
    try {
      for (const operator of config.identities) {
        const identityPem = await readFile(operator.certificatePath);
        const certificate = new X509Certificate(identityPem);
        const now = Date.now();
        if (Date.parse(certificate.validFrom) > now || Date.parse(certificate.validTo) < now) throw new Error('Certificado fora da validade.');
        const privateKey = createPrivateKey(await readFile(operator.privateKeyPath));
        if (!certificate.checkPrivateKey(privateKey)) throw new Error('Chave privada não corresponde ao certificado.');
        const clientKey = `${operator.peerEndpoint}\0${operator.tlsCertificatePath}\0${operator.peerHostAlias}`;
        let client = ledger.clients.get(clientKey);
        if (!client) {
          client = new Client(operator.peerEndpoint, credentials.createSsl(await readFile(operator.tlsCertificatePath)), {
            'grpc.ssl_target_name_override': operator.peerHostAlias,
            'grpc.max_receive_message_length': 2 * 1024 * 1024,
          });
          ledger.clients.set(clientKey, client);
        }
        const gateway = connect({ client, identity: { mspId: operator.mspId, credentials: identityPem },
          signer: signers.newPrivateKeySigner(privateKey), hash: hash.sha256,
          // Limita as consultas (evaluate) a 30 segundos; o rastreio usa TRACE_DEADLINE_MS.
          evaluateOptions: () => ({ deadline: Date.now() + 30_000 }),
          // Limita o endosso a 15 segundos.
          endorseOptions: () => ({ deadline: Date.now() + 15_000 }),
          // Limita o envio a cinco segundos.
          submitOptions: () => ({ deadline: Date.now() + 5_000 }),
          // Aplica o prazo configurado à consulta de confirmação.
          commitStatusOptions: () => ({ deadline: Date.now() + commitTimeoutMs }),
        });
        const network = gateway.getNetwork(config.channelName);
        ledger.connections.set(operator.id, { gateway, contract: network.getContract(config.chaincodeName), qscc: network.getContract('qscc') });
      }
      return ledger;
    } catch (error) { ledger.close(); throw error; }
  }

  // Seleciona a conexão do operador.
  private connection(id: string) {
    const connection = this.connections.get(id);
    if (!connection) throw new Error('Identidade não configurada.');
    return connection;
  }

  // Lê um cadastro no contrato.
  async get(operatorId: string, type: ResourceType, id: string): Promise<unknown> {
    const bytes = await this.connection(operatorId).contract.newProposal(names[type].get, { arguments: [id] }).evaluate();
    return JSON.parse(Buffer.from(bytes).toString('utf8'));
  }

  // Solicita uma página de medicamentos ou unidades.
  async list(operatorId: string, type: ResourceType, pagination: Pagination): Promise<unknown> {
    const method = type === 'medication' ? 'ListMedications' : 'ListUnits';
    const bytes = await this.connection(operatorId).contract.newProposal(method, { arguments: [String(pagination.pageSize), pagination.bookmark] }).evaluate();
    return JSON.parse(Buffer.from(bytes).toString('utf8'));
  }

  // Consulta o inventário por localização.
  async getInventory(operatorId: string, location: string): Promise<unknown> {
    const bytes = await this.connection(operatorId).contract.newProposal('GetInventory', { arguments: [location] }).evaluate();
    return JSON.parse(Buffer.from(bytes).toString('utf8'));
  }

  // Busca o recibo da operação no contrato.
  async getOperation(operatorId: string, operationId: string): Promise<CommittedOperation> {
    const bytes = await this.connection(operatorId).contract.newProposal('GetOperation', { arguments: [operationId] }).evaluate();
    return JSON.parse(Buffer.from(bytes).toString('utf8')) as CommittedOperation;
  }

  // Obtém o endosso do cadastro e devolve a transação pronta para envio.
  async prepare(operatorId: string, type: ResourceType, operationId: string, input: CatalogInput): Promise<PreparedWrite> {
    return this.endorse(this.connection(operatorId).contract.newProposal(names[type].create, { arguments: [operationId, input.id, JSON.stringify(input.payload)] }));
  }

  /** RecordEvent: envelope e hashes em argumentos públicos; núcleo e payload canônicos somente no transient. */
  async prepareEvent(operatorId: string, args: RecordEventArguments, transient: RecordEventTransient): Promise<PreparedWrite> {
    return this.endorse(this.connection(operatorId).contract.newProposal('RecordEvent', { arguments: args,
      transientData: { nucleo: transient.nucleo, payload: transient.payload } }));
  }

  // Executa uma consulta de eventos sem gravar no ledger; o rastreio tem prazo maior.
  async evaluateEvent(operatorId: string, method: EventQueryMethod, args: string[]): Promise<unknown> {
    const options = method === 'TraceEvent' ? { deadline: Date.now() + TRACE_DEADLINE_MS } : undefined;
    const bytes = await this.connection(operatorId).contract.newProposal(method, { arguments: args }).evaluate(options);
    return JSON.parse(Buffer.from(bytes).toString('utf8'));
  }

  // Localiza o bloco da transação.
  async blockNumber(operatorId: string, transactionId: string): Promise<number | undefined> {
    const bytes = await this.connection(operatorId).qscc.newProposal('GetBlockByTxID', { arguments: [this.channelName, transactionId] }).evaluate();
    return blockNumberFromBlock(bytes);
  }

  /** Mesmo fluxo para catálogo e eventos: endorse agora; submit e commit status sob controle do executor de operações. */
  private async endorse(proposal: Proposal): Promise<PreparedWrite> {
    const transaction = await proposal.endorse();
    // Envia a transação endossada e devolve os dados para acompanhar a confirmação.
    return { transactionId: transaction.getTransactionId(), submit: async () => {
      const submitted = await transaction.submit();
      // Consulta o resultado da transação enviada.
      return { commitBytes: Buffer.from(submitted.getBytes()).toString('base64'), status: () => submitted.getStatus() };
    } };
  }

  // Consulta a confirmação da transação com prazo limitado.
  async status(operatorId: string, commitBytes: string) {
    return this.connection(operatorId).gateway.newCommit(Buffer.from(commitBytes, 'base64')).getStatus({ deadline: Date.now() + this.commitTimeoutMs });
  }

  // Encerra as conexões com o Fabric.
  close(): void {
    for (const { gateway } of this.connections.values()) gateway.close();
    for (const client of this.clients.values()) client.close();
  }
}
