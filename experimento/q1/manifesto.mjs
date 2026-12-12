// Coleta dos metadados do manifesto.
// Somente leitura do ambiente; cada item falho fica registrado com o erro, sem interromper.
// Certificados entram só por hash e atributos; caminhos privados, chaves e tokens ficam de fora.
import { execFileSync } from 'node:child_process';
import { createHash, X509Certificate } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { cpus, homedir, platform, release, totalmem, arch } from 'node:os';
import { join } from 'node:path';
import { versaoSqlite } from '../legados/sistemas.mjs';

// Calcula o SHA-256 hexadecimal dos dados coletados.
const sha = (dados) => createHash('sha256').update(dados).digest('hex');

// Converte uma falha de coleta em mensagem curta.
function tentar(fn) {
  try { return fn(); } catch (erro) { return { erro: String(erro?.message ?? erro).split('\n')[0].slice(0, 300) }; }
}

// Executa um comando para coletar dados do ambiente.
function cmd(programa, args, opcoes = {}) {
  return execFileSync(programa, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 20_000, ...opcoes }).trim();
}

/** Atributos Fabric CA (extensão 1.2.3.4.5.6.7.8.1) lidos do DER do certificado. */
export function atributosFabric(der) {
  const texto = der.toString('latin1');
  const inicio = texto.indexOf('{"attrs":');
  if (inicio < 0) return null;
  let nivel = 0;
  for (let i = inicio; i < texto.length; i++) {
    if (texto[i] === '{') nivel++;
    else if (texto[i] === '}' && --nivel === 0) return JSON.parse(Buffer.from(texto.slice(inicio, i + 1), 'latin1').toString('utf8')).attrs;
  }
  return null;
}

// Coleta informações dos certificados da rede.
function certificados(raiz, identidades) {
  const config = JSON.parse(readFileSync(join(raiz, 'api', 'config.json'), 'utf8'));
  const resultado = {};
  for (const id of identidades) {
    const entrada = config.identities.find((i) => i.id === id);
    if (!entrada) { resultado[id] = { erro: 'identidade ausente na configuração da API' }; continue; }
    resultado[id] = tentar(() => {
      const pem = readFileSync(entrada.certificatePath);
      const cert = new X509Certificate(pem);
      return { msp: entrada.mspId, sha256Der: sha(cert.raw), sujeito: cert.subject.replace(/\n/g, ', '), emissor: cert.issuer.replace(/\n/g, ', '),
        validoDe: cert.validFrom, validoAte: cert.validTo, atributos: atributosFabric(cert.raw) };
    });
  }
  return resultado;
}

// Consulta o ambiente Docker da execução.
function docker() {
  const versao = tentar(() => JSON.parse(cmd('docker', ['version', '--format', '{{json .}}'])));
  const info = tentar(() => JSON.parse(cmd('docker', ['info', '--format', '{{json .}}'])));
  const nomes = tentar(() => cmd('docker', ['ps', '--filter', 'name=medlog-ca', '--format', '{{.Names}}']).split('\n').filter(Boolean).sort());
  const conteineres = Array.isArray(nomes) ? nomes.map((nome) => tentar(() => {
    const [c] = JSON.parse(cmd('docker', ['inspect', nome]));
    const [img] = JSON.parse(cmd('docker', ['image', 'inspect', c.Image]));
    return { nome, imagem: c.Config.Image, imagemId: c.Image, repoDigests: img.RepoDigests ?? [], plataforma: `${img.Os}/${img.Architecture}`, iniciadoEm: c.State?.StartedAt };
  })) : nomes;
  return {
    motor: versao.erro ? versao : { cliente: versao.Client?.Version, servidor: versao.Server?.Version, contexto: versao.Client?.Context ?? null },
    vm: info.erro ? info : { sistema: info.OperatingSystem, kernel: info.KernelVersion, arquitetura: info.Architecture, cpus: info.NCPU, memoriaBytes: info.MemTotal, nome: info.Name },
    conteineres,
  };
}

// Identifica o contrato instalado na rede.
function chaincode(raiz) {
  const pacotes = tentar(() => JSON.parse(readFileSync(join(raiz, 'package-ids.json'), 'utf8')));
  // Consulta somente leitura da definição comprometida, num contêiner descartável com a MSP Admin da Org1
  // montada só para leitura (a identidade do próprio peer não satisfaz /Channel/Application/Writers).
  const definicao = tentar(() => {
    const org = join(raiz, 'organizations', 'peerOrganizations', 'org1.example.com');
    const rede = cmd('docker', ['inspect', 'medlog-ca-peer1', '--format', '{{range $k,$v := .NetworkSettings.Networks}}{{$k}}{{end}}']);
    const bruto = JSON.parse(cmd('docker', ['run', '--rm', '--network', rede, '-v', `${join(org, 'users', 'Admin@org1.example.com', 'msp')}:/admin-msp:ro`,
      '-v', `${join(org, 'peers', 'peer0.org1.example.com', 'tls', 'ca.crt')}:/tls-ca.crt:ro`, '-e', 'CORE_PEER_LOCALMSPID=Org1MSP', '-e', 'CORE_PEER_MSPCONFIGPATH=/admin-msp',
      '-e', 'CORE_PEER_TLS_ENABLED=true', '-e', 'CORE_PEER_TLS_ROOTCERT_FILE=/tls-ca.crt', '-e', 'CORE_PEER_ADDRESS=peer0.org1.example.com:7051',
      'hyperledger/fabric-peer:2.5.16', 'peer', 'lifecycle', 'chaincode', 'querycommitted', '-C', 'medlog', '-n', 'medlog', '-O', 'json'], { timeout: 60_000 }));
    return { sequence: bruto.sequence, version: bruto.version, endorsement_plugin: bruto.endorsement_plugin, validation_plugin: bruto.validation_plugin,
      approvals: bruto.approvals, sha256Definicao: sha(JSON.stringify(bruto)), colecoes: (bruto.collections?.config ?? []).map((c) => c.Payload?.StaticCollectionConfig?.name ?? null) };
  });
  const binario = tentar(() => ({ sha256: sha(readFileSync(join(raiz, 'medlog-chaincode'))) }));
  return { pacotes, definicaoComprometida: definicao, binarioCcaas: binario };
}

// Reúne os dados de ambiente e versões da execução.
export function coletarManifesto({ repo, execucaoId, piloto, inicioUtc, parametros, plano, identidades, unidades }) {
  const raiz = process.env.MEDLOG_RUNTIME_DIR || join(homedir(), 'medlog-runtime', 'ca');
  const git = tentar(() => ({ revisao: cmd('git', ['rev-parse', 'HEAD'], { cwd: repo }), ramo: cmd('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: repo }),
    alteracoesLocais: cmd('git', ['status', '--porcelain'], { cwd: repo }).split('\n').filter(Boolean).length }));
  const versoes = tentar(() => Object.fromEntries(readFileSync(join(repo, 'network', 'versions.env'), 'utf8').split('\n')
    .filter((l) => /^[A-Z_]+=/.test(l)).map((l) => l.split('='))));
  const apiPacote = tentar(() => JSON.parse(readFileSync(join(repo, 'api', 'package.json'), 'utf8')));
  const colecoes = tentar(() => ({ arquivo: 'network/poc/collections.json', sha256: sha(readFileSync(join(repo, 'network', 'poc', 'collections.json'))) }));
  return {
    execucao_id: execucaoId,
    questao: 'Q1',
    piloto,
    protocolo: { documento: 'docs/experimento/03-desenho.md', sha256: tentar(() => sha(readFileSync(join(repo, 'docs', 'experimento', '03-desenho.md')))) },
    git,
    inicio_utc: inicioUtc,
    host: { plataforma: platform(), release: release(), arquitetura: arch(), cpu: cpus()[0]?.model ?? null, cpus: cpus().length, memoriaBytes: totalmem(),
      macos: tentar(() => cmd('sw_vers', ['-productVersion'])), modelo: tentar(() => cmd('sysctl', ['-n', 'hw.model'])) },
    docker: docker(),
    versoes: { pins: versoes, node: process.version, sqliteSimuladores: versaoSqlite(), api: apiPacote.erro ? apiPacote : { nome: apiPacote.name, versao: apiPacote.version, dependencias: apiPacote.dependencies } },
    api: { url: process.env.MEDLOG_API_URL || 'http://127.0.0.1:3000', saude: null },
    chaincode: { nome: 'medlog', canal: 'medlog', ...chaincode(raiz) },
    politica: { endosso: "OR('Org1MSP.peer','Org2MSP.peer')", fonte: 'scripts/poc.py (--signature-policy)' },
    colecoes,
    certificados: certificados(raiz, identidades),
    unidades,
    parametros,
    plano,
  };
}
