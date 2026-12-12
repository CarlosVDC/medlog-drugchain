import { readFile, stat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';

export interface OperatorConfig {
  id: string;
  tokenSha256: string;
  mspId: string;
  certificatePath: string;
  privateKeyPath: string;
  tlsCertificatePath: string;
  peerEndpoint: string;
  peerHostAlias: string;
}

export interface AppConfig {
  host: '127.0.0.1';
  port: number;
  channelName: string;
  chaincodeName: string;
  operationStorePath: string;
  identities: OperatorConfig[];
}

// Verifica se o arquivo tem acesso restrito.
export async function assertPrivateFile(path: string): Promise<void> {
  const info = await stat(path);
  if (!info.isFile() || (info.mode & 0o077) !== 0 || info.uid !== process.getuid?.()) {
    throw new Error('Arquivo privado deve pertencer ao usuário atual e ter permissão 0600.');
  }
}

// Carrega e valida as opções de execução da API.
export async function loadConfig(path: string): Promise<AppConfig> {
  await assertPrivateFile(path);
  const config = JSON.parse(await readFile(path, 'utf8')) as AppConfig;
  if (config.host !== '127.0.0.1' || !Number.isInteger(config.port) || config.port < 1024 || config.port > 65535 ||
      !/^[a-z][a-z0-9-]{0,63}$/.test(config.channelName) || !/^[a-z][a-z0-9-]{0,63}$/.test(config.chaincodeName) ||
      !isAbsolute(config.operationStorePath) || !Array.isArray(config.identities) || config.identities.length < 1) {
    throw new Error('Configuração local inválida.');
  }
  const ids = new Set<string>();
  const tokens = new Set<string>();
  for (const identity of config.identities) {
    if (!/^[a-z][a-z0-9-]{0,63}$/.test(identity.id) || ids.has(identity.id) ||
        !/^[a-f0-9]{64}$/.test(identity.tokenSha256) || tokens.has(identity.tokenSha256) ||
        !['Org1MSP', 'Org2MSP'].includes(identity.mspId) ||
        !/^(localhost|127\.0\.0\.1):[0-9]{4,5}$/.test(identity.peerEndpoint) ||
        !/^peer0\.org[12]\.example\.com$/.test(identity.peerHostAlias)) {
      throw new Error('Identidade local inválida.');
    }
    if (identity.peerHostAlias !== (identity.mspId === 'Org1MSP' ? 'peer0.org1.example.com' : 'peer0.org2.example.com')) {
      throw new Error('MSP e peer da identidade devem corresponder.');
    }
    for (const file of [identity.certificatePath, identity.privateKeyPath, identity.tlsCertificatePath]) {
      if (!isAbsolute(file)) throw new Error('Arquivos de identidade precisam de caminhos absolutos.');
    }
    await assertPrivateFile(identity.privateKeyPath);
    ids.add(identity.id);
    tokens.add(identity.tokenSha256);
  }
  return config;
}
