# MedLog Drugchain

O MedLog é um registro auditável da logística de medicamentos de uma rede municipal de saúde (compra, empenho, recebimento, transferência entre almoxarifado e UBS, dispensação, perdas e correções), construído sobre Hyperledger Fabric. Os sistemas de origem enviam eventos pela API; a rede valida as regras de fluxo e as permissões de cada identidade e guarda o hash de cada evento, o que permite detectar alterações feitas depois nos bancos dos sistemas legados.

Código do Trabalho de Conclusão de Curso de **Carlos Vinicius Dearo de Carvalho**, orientado pelo **Prof. Helton Molina Sapia**, Ciência da Computação, Universidade do Oeste Paulista (Unoeste), 2026. Todos os dados são sintéticos.

## Requisitos

| Item | Versão |
|---|---|
| Sistema | macOS em Apple Silicon (ARM64). O `bootstrap-tools.py` baixa binários `darwin-arm64` e as imagens rodam em `linux/arm64`. |
| Docker | Docker Desktop ou OrbStack ligado, com Docker Compose |
| Memória | cerca de 8 GB livres para a rede (10 containers) |
| Node.js | 22.23.2 (o `scripts/check.py` exige essa versão exata) |
| npm | 11.5.1, instalado dentro do projeto em `.local/npm` |
| Python | 3.12 ou mais novo |
| Go | 1.26.8, instalado pelo bootstrap em `.local/` |
| Hyperledger Fabric | 2.5.16 (binários e `fabric-samples` no commit `8fa2ccc`, instalados pelo bootstrap) |
| Fabric CA | 1.5.22 (imagem Docker) |
| CouchDB | 3.4.2 (imagem Docker) |
| Outros | `git`, `curl`, `openssl`, `lsof` |

As versões fixadas estão em `network/versions.env`. Nada é instalado fora do projeto, exceto as imagens Docker.

## Preparar as ferramentas

Na raiz do repositório:

```sh
python3 scripts/bootstrap-tools.py   # Go 1.26.8, Fabric 2.5.16 e fabric-samples em .local/, com SHA-256 conferido
npm install --prefix .local/npm --ignore-scripts --no-audit --no-fund --save-exact npm@11.5.1
```

## Subir a rede, a API e a interface

```sh
scripts/experimento/ambiente.sh up       # rede, chaincode, identidades, API, interface e cenário de exemplo
scripts/experimento/ambiente.sh status   # containers, API e identidades
```

Na primeira vez leva alguns minutos. O `up` é idempotente: sobe só o que falta.

- API: http://127.0.0.1:3000 (`curl -s http://127.0.0.1:3000/health` responde `{"status":"up"}`; documentação OpenAPI em `/docs`).
- Interface de demonstração: http://127.0.0.1:5173.

Nenhuma chave, certificado ou token vem no repositório. O `up` gera tudo na primeira execução dentro de `MEDLOG_RUNTIME_DIR` (padrão `~/medlog-runtime/ca`, fora do repositório; não use `/tmp`):

1. `scripts/network.py ca up` sobe três Fabric CA (Org1MSP almoxarifado, Org2MSP UBS e OrdererMSP) e emite os certificados de assinatura e TLS do orderer, dos peers, dos administradores e dos operadores sintéticos, com os atributos de permissão assinados no certificado (`scripts/fabric_ca.py`).
2. `scripts/experimento/identidades-sistema.py` emite as identidades dos três sistemas de origem (`sys-compras`, `sys-almox`, `sys-dispensacao`).
3. `api/scripts/create-runtime-config.mjs` gera um token aleatório por identidade e grava `api/config.json` (só com o SHA-256 dos tokens) e `api/tokens.json` no runtime.

Guarde a pasta do runtime: sem ela a rede existente não sobe de novo.

Se a API foi encerrada à força (máquina desligada, processo morto), ela deixa `api.lock` no diário e não sobe de novo (o log `~/medlog-runtime/ca/api-server.log` mostra `STARTUP_FAILED`). O lock só é removido se o processo dono não existir mais:

```sh
(cd api && node scripts/recover-lock.mjs ~/medlog-runtime/ca/api/config.json)
scripts/experimento/ambiente.sh up
```

## Demonstração ao vivo

Com o ambiente criado, cinco scripts em `scripts/demo/` cuidam da demonstração da interface. Nenhum deles apaga o ledger:

```sh
scripts/demo/preparar.sh   # sobe o que faltar (ambiente.sh up), limpa trava obsoleta da API, garante o cenário de exemplo e abre 5 abas, o editor e o reconciliador
scripts/demo/conferir.sh   # só leitura, em segundos: rede, API, interface e dados dos 5 passos (--completo inclui o rastreio, ~20 s)
scripts/demo/reconciliador.sh  # reabre a vigia se a janela foi fechada
scripts/demo/adulterar.sh  # altera um lote ou quantidade ao acaso na cópia vigiada. Enter ou Ctrl+C desfaz
scripts/demo/encerrar.sh   # ambiente.sh down, preservando o ledger
```

Os 5 passos usam o cenário de exemplo, no perfil "Financeiro do almoxarifado":

1. **Eventos**: a linha do tempo da requisição `compras-req-2026-0001` até a correção, com o autor tirado do certificado.
2. **Registrar evento → Recebimento** citando o empenho `compras-emp-2026-0007` (em "Outro identificador"), com "Usar o medicamento do empenho marcado" e 1 unidade: a rede recusa com `BALANCE_EXCEEDED`, porque o empenho já foi todo recebido.
3. **Registrar evento → Requisição** de 1 comprimido de Dipirona 500 mg. O Ego Lite prepara um identificador novo a cada ensaio e deixa o envio a cargo de quem apresenta.
4. **Rastrear** `almox-rec-2026-0101`: da compra até as duas dispensações (a consulta leva cerca de 20 s com o ledger do experimento). O prazo do rastreio é de 120 s na API e 130 s na ponte da interface, que usa 70 s nas demais chamadas.
5. **Verificar integridade** de `ubsa-disp-2026-0002`: "Usar o payload registrado" confere; "Simular adulteração" não confere.

A demonstração opcional com o reconciliador precisa de uma pasta com os SQLite de legados já publicados no ledger (`MEDLOG_DEMO_LEGADOS`, padrão `~/medlog-runtime/demo-slide19`). O reconciliador monitora cópias em `demo-vigia` no runtime e alerta quando detecta uma divergência com o ledger.

## Rodar os testes

```sh
python3 scripts/check.py                                                        # chaincode Go, API e interface
node --test experimento/legados/test/*.test.mjs experimento/q1/test/*.test.mjs  # Q1
python3 -m unittest experimento.q2q3.test_experimento                           # Q2 e Q3
```

## Rodar o experimento

Com o ambiente no ar e a partir da raiz. Rode **uma coleta de cada vez**: Q1 e Q2/Q3 ao mesmo tempo disputam a mesma chave de estoque na rede e geram conflitos MVCC. Cada execução grava `manifesto.json`, `rodadas.csv`, `evidencias.jsonl` e `metricas.json` em `experimento/resultados/<execucao_id>/`.

A coleta principal usa **30 rodadas** com as **sementes fixas 20261005 a 20261034** (rodada *r* usa a semente 20261004 + *r*). O piloto de Q2/Q3 usa a semente 20261004; o piloto da Q1 repete só a rodada 1. Pilotos ficam fora da amostra. A ordem dos cenários em cada rodada e os valores de cada ocorrência saem dessas sementes, então duas coletas fazem as mesmas operações.

**Q1: alteração no banco de um sistema legado e detecção pelo reconciliador** (19 cenários: 9 alterações, 9 controles e 1 verificação de preservação; cerca de 3 horas):

```sh
node experimento/q1/executar.mjs --modo piloto   --carga-concorrente nenhuma   # opcional, 1 rodada
node experimento/q1/executar.mjs --modo completo --carga-concorrente nenhuma
node experimento/q1/metricas.mjs experimento/resultados/<execucao_id>          # recalcula as métricas
```

Uma coleta interrompida continua com `--modo completo --retomar <execucao_id>`.

**Q2 e Q3: fluxo inválido e controle de acesso** (55 cenários; de 5 a 6 horas). A coleta principal exige um piloto validado na mesma revisão Git e no mesmo ambiente:

```sh
python3 -m experimento.q2q3.executar --piloto --execucao-id q2q3-piloto
python3 -m experimento.q2q3.executar --piloto-aprovado experimento/resultados/q2q3-piloto --execucao-id q2q3-principal
```

## Resultados esperados

Execução de referência do TCC, para comparar com a sua (74 cenários × 30 rodadas = 2.220 ocorrências):

| Questão | Ocorrências | Resultado esperado |
|---|---:|---|
| Q1 | 570 (19 × 30) | 270/270 alterações detectadas; 0 alarmes em 270 controles; registro original preservado em 540/540 (270 alterações + 270 controles); verificação via API 30/30 conforme |
| Q2 | 600 (20 × 30) | 300/300 operações inválidas bloqueadas; 300/300 controles válidos aceitos |
| Q3 | 1.050 (35 × 30) | 630/630 operações não autorizadas bloqueadas; 390/390 controles válidos aceitos; verificação Q3-A01 30/30 conforme |
| **Total** | **2.220** | 0 ocorrências inconclusivas |

O tempo de detecção da Q1 depende da máquina; na execução de referência a média foi 485,7 ms (desvio 289,9 ms, janela de varredura de 1 s).

### Dados brutos da execução de referência

A pasta `dados-brutos/` traz os dados das duas execuções usadas no TCC, para comparar ocorrência por ocorrência:

- `dados-brutos/q1/`: Q1 (570 ocorrências).
- `dados-brutos/q2q3/`: Q2 e Q3 (1.650 ocorrências).

Em cada uma, `rodadas.csv` tem uma linha por ocorrência (cenário, rodada, semente, código de resposta e resultado), `metricas.json` tem as métricas calculadas e `manifesto.json` registra as versões, as imagens Docker e os parâmetros da execução.

## Estrutura

- `chaincode/poc/`: smart contract em Go (eventos, catálogo, estoque, regras e permissões), executado como serviço (CCaaS).
- `api/`: API HTTP em TypeScript/Express que assina e envia as transações pelo Fabric Gateway; `openapi.json` descreve as rotas.
- `frontend/`: interface de demonstração e o servidor local (`server.mjs`) que guarda os tokens fora do navegador.
- `network/`: versões fixadas, coleção privada (`collections.json`) e hashes dos downloads das ferramentas.
- `scripts/`: bootstrap das ferramentas, criação e operação da rede e das CAs, testes (`check.py`) e cenário de exemplo.
- `scripts/experimento/`: `ambiente.sh` (sobe, para e mostra o estado do ambiente) e emissão das identidades dos sistemas.
- `scripts/demo/`: preparar, conferir e encerrar a demonstração ao vivo, e a Q1 no terminal (`adulterar.sh`).
- `experimento/legados/`: simuladores dos três sistemas legados (SQLite), injetor de alterações e reconciliador.
- `experimento/q1/`: executor, protocolo e métricas da Q1.
- `experimento/q2q3/`: executor, cenários, oráculos e métricas de Q2 e Q3.
- `dados-brutos/`: dados da execução de referência do TCC (Q1 e Q2/Q3).

## Desligar sem perder dados

```sh
scripts/experimento/ambiente.sh down   # para a interface, a API e os containers; ledger, volumes e chaves ficam
scripts/experimento/ambiente.sh up     # sobe de novo com o mesmo ledger
```

Não apague `MEDLOG_RUNTIME_DIR` nem os volumes Docker `medlog-ca`. Para recomeçar do zero, com ledger e chaves novos: `scripts/experimento/ambiente.sh reset --confirmar` (move o runtime antigo para `~/medlog-runtime/descartado-<data>`).

## Licença

MIT. Ver [LICENSE](LICENSE).
