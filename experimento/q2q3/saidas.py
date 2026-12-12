"""Esquema do protocolo, validação cruzada e métricas do desenho experimental."""

import csv
import json

from .api import json_texto
from .oraculos import exigir


COLUNAS = (
    "execucao_id,cenario_id,rodada,semente,ordem,questao,classe,sistema,identidade,msp,unidade,"
    "tipo_evento,evento_id,operacao_id,transacao_id,campo,resultado_esperado,resultado_observado,"
    "http_status,codigo_http,estado_commit,codigo_validacao_fabric,intervencao_confirmada,"
    "efeito_esperado_ok,original_preservado,nucleo_hash_confere,payload_hash_confere,"
    "nucleo_publico_confere,bloqueada,detectada,falso_positivo,t0_utc,t0_ns,tdet_utc,tdet_ns,"
    "delta_ms,janela_ms,latencia_ms,estado_rodada,motivo,evidencia_id"
).split(",")
CHAVE = ("execucao_id", "cenario_id", "rodada")


def csv_valor(valor):
    """Converte o valor para a representação usada no CSV."""
    if isinstance(valor, bool):
        return str(valor).lower()
    return "" if valor is None else str(valor)


def linha_csv(linha):
    """Formata uma linha conforme as colunas de saída."""
    return {coluna: csv_valor(linha[coluna]) for coluna in COLUNAS}


def gravar_json(destino, objeto):
    """Salva o documento JSON no disco."""
    temporario = destino.with_suffix(".tmp")
    temporario.write_text(json.dumps(objeto, ensure_ascii=False, indent=2, allow_nan=False) + "\n", encoding="utf-8")
    temporario.replace(destino)


def validar(diretorio, manifesto):
    """Cruza o plano e os arquivos de resultados para detectar inconsistências."""
    with (diretorio / "rodadas.csv").open(encoding="utf-8", newline="") as arquivo:
        leitor = csv.DictReader(arquivo)
        exigir(leitor.fieldnames == COLUNAS, "Cabeçalho CSV fora do protocolo")
        csv_ = list(leitor)
    with (diretorio / "evidencias.jsonl").open(encoding="utf-8") as arquivo:
        evidencias = [json.loads(linha) for linha in arquivo]
    plano = manifesto["plano"]
    exigir(len(csv_) == len(evidencias) == len(plano), "Quantidade de linhas diverge do plano")
    ids = set()
    for linha, evidencia, previsto in zip(csv_, evidencias, plano, strict=True):
        exigir(linha == linha_csv(evidencia), "Colunas de CSV/JSONL divergentes")
        exigir(all(evidencia[k] == v for k, v in previsto.items()), "Ocorrência divergente do plano")
        chave = tuple(evidencia[k] for k in CHAVE)
        exigir(chave not in ids, "Ocorrência duplicada")
        ids.add(chave)
        if evidencia["intervencao_confirmada"]:
            alvo = [p for p in evidencia["pedidos"]
                    if p["metodo"] == "POST" and p["chave_idempotente"] == evidencia["operacao_id"]]
            exigir(len(alvo) == 1 and alvo[0]["http_status"] == evidencia["http_status"]
                   and alvo[0]["codigo_http"] == evidencia["codigo_http"], "POST alvo ausente ou divergente")
        if evidencia["bloqueada"]:
            exigir(evidencia["classe"] == "invalida" and evidencia["intervencao_confirmada"]
                   and evidencia["estado_rodada"] == "conforme"
                   and evidencia["registro_publico_depois"] is None
                   and evidencia["estado_antes"] == evidencia["estado_depois"],
                   "Bloqueio sem evidência de preservação")
    return evidencias


def taxa(numerador, denominador):
    """Calcula a proporção considerando denominadores vazios."""
    return 100 * numerador / denominador if denominador else "NA"


def contagem(linhas):
    """Conta as ocorrências planejadas, enviadas e conclusivas."""
    enviadas = [l for l in linhas if l["intervencao_confirmada"]]
    return {
        "planejadas": len(linhas), "enviadas": len(enviadas),
        "conclusivas": sum(l["estado_rodada"] != "inconclusivo" for l in linhas),
        "inconclusivas": sum(l["estado_rodada"] == "inconclusivo" for l in linhas),
        "conformes": sum(l["estado_rodada"] == "conforme" for l in linhas),
    }


def resumir(linhas):
    """Consolida os resultados das ocorrências."""
    invalidas = [l for l in linhas if l["classe"] == "invalida"]
    controles = [l for l in linhas if l["classe"] == "controle"]
    verificacoes = [l for l in linhas if l["classe"] == "verificacao"]
    bloqueio, aceitacao = contagem(invalidas), contagem(controles)
    bloqueio["bloqueadas"] = sum(l["bloqueada"] is True for l in invalidas)
    bloqueio["taxa_pct"] = taxa(bloqueio["bloqueadas"], bloqueio["enviadas"])
    aceitacao["aceitos"] = sum(l["estado_commit"] == "VALID" for l in controles)
    aceitacao["falsos_bloqueios"] = sum(l["falso_positivo"] is True for l in controles)
    aceitacao["taxa_pct"] = taxa(aceitacao["aceitos"], aceitacao["enviadas"])
    aceitacao["taxa_falso_bloqueio_pct"] = taxa(aceitacao["falsos_bloqueios"], aceitacao["enviadas"])
    verificacao = contagem(verificacoes)
    principais = invalidas + controles
    decisao = "contraexemplo" if any(l["estado_rodada"] == "divergente" for l in principais) else (
        "inconclusiva" if any(l["estado_rodada"] == "inconclusivo" for l in principais) else "conforme"
    )
    return {"M1": bloqueio, "controles": aceitacao, "verificacao": verificacao, "decisao": decisao}


def metricas(linhas, piloto):
    """Calcula os indicadores do experimento."""
    cenarios = sorted({l["cenario_id"] for l in linhas})
    return {
        "fase": "piloto" if piloto else "principal",
        "por_cenario": {cenario: resumir([l for l in linhas if l["cenario_id"] == cenario]) for cenario in cenarios},
        "por_questao": {q: resumir([l for l in linhas if l["questao"] == q]) for q in ("Q2", "Q3")},
        "geral": resumir(linhas),
        "divergencias": [{k: l[k] for k in (*CHAVE, "http_status", "codigo_http", "estado_commit", "motivo")}
                         for l in linhas if l["estado_rodada"] == "divergente"],
    }


def gravar_rodada(arquivo_csv, arquivo_jsonl, linha):
    """Registra os resultados e as evidências da rodada."""
    escritor = csv.DictWriter(arquivo_csv, fieldnames=COLUNAS)
    escritor.writerow(linha_csv(linha))
    arquivo_jsonl.write(json_texto(linha) + "\n")
    arquivo_csv.flush()
    arquivo_jsonl.flush()
