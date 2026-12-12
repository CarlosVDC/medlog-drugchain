"""Executa o piloto ou a coleta principal de Q2 e Q3 pela API do MedLog."""

import argparse
import csv
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time
from urllib.parse import urlencode, urlsplit
from urllib.request import urlopen
from uuid import uuid4

from .ambiente import comando, ler_json, metadados, perfis
from .api import Api, Origens, json_texto
from .cenarios import (
    COMPRAS, CONFIRMACAO, CORRECAO, DISPENSACAO, ENVIO, PERDA, RECEBIMENTO,
    PERFIS, UNIDADES, Fixture, hash_hex, plano,
)
from .oraculos import DOMINIO, Estado, classificar, confere_registro, exigir, impressao, leitor_evento
from .saidas import COLUNAS, gravar_json, gravar_rodada, metricas, validar


RAIZ = Path(__file__).resolve().parents[2]
ENDPOINT = "/v1/events"
CATALOGO = "almox-admin"
VISIBILIDADE_TIMEOUT_S = 30
VISIBILIDADE_INTERVALO_S = 1


def validar_catalogo(api, execucao):
    """Confere os cadastros necessários à execução."""
    for unidade, identidade in UNIDADES.items():
        msp = PERFIS[identidade][1]
        tipo = "ALMOX" if unidade == "ALMOX" else "UBS"
        esperado = {"id": unidade, "name": f"{unidade} sintética", "type": tipo, "mspId": msp}
        res = api.pedir(CATALOGO, "GET", f"/v1/units/{unidade}")
        if res.ausente:
            chave = hash_hex(f"{execucao}:unidade:{unidade}")[:32]
            _, final = api.escrever(CATALOGO, "/v1/units", chave, esperado)
            exigir(final.valido(chave, "unit", unidade), f"Cadastro de {unidade} sem VALID")
            res = api.pedir(CATALOGO, "GET", f"/v1/units/{unidade}")
        corpo = api.exigir_leitura(res, unidade)
        exigir(corpo.get("active") is True and corpo.get("mspId") == msp and corpo.get("type") == tipo,
               f"{unidade} fora do perfil experimental")


def cadastrar_medicamento(api, fixture):
    """Registra o medicamento exclusivo da ocorrência."""
    identificador = fixture.medicamento
    chave = fixture.chave("cadastro-medicamento")
    corpo = {"id": identificador, "name": f"Medicamento sintético {identificador}",
             "activeIngredient": "Insumo sintético", "strength": "500 mg",
             "dosageForm": "Comprimido", "unit": "comprimido"}
    _, final = api.escrever(CATALOGO, "/v1/medications", chave, corpo)
    exigir(final.valido(chave, "medication", identificador),
           f"Cadastro do medicamento sem VALID: HTTP {final.http}/{final.codigo}/{final.commit}")


def publicar(api, origens, evento, ao_enviar=None):
    """Carrega o fato na origem e envia o evento à API."""
    return api.escrever(evento.identidade, ENDPOINT, evento.chave, origens.carregar(evento), ao_enviar)


def aguardar_visibilidade(api, evento, recibo):
    """O VALID confirma o peer consultado, enquanto o outro ainda pode aplicar o bloco."""
    msp = PERFIS[evento.identidade][1]
    if evento.tipo in {RECEBIMENTO, ENVIO, CONFIRMACAO, DISPENSACAO, PERDA}:
        leitor = COMPRAS if msp == "Org2MSP" else "ubs-a"
    else:
        leitor = leitor_evento(evento)
        if msp == PERFIS[leitor][1]:
            return
    prazo = time.monotonic() + VISIBILIDADE_TIMEOUT_S
    endpoint = f"{ENDPOINT}/{evento.id}"
    while time.monotonic() < prazo:
        res = api.pedir(leitor, "GET", endpoint, prazo=prazo)
        if res is None:
            break
        if res.http == 200:
            exigir(res.corpo is not None and res.corpo.get("transactionId") == recibo.transacao,
                   f"Evento {evento.id} visível com transação divergente em {leitor}")
            return
        exigir(res.ausente, f"Consulta de visibilidade de {evento.id}: HTTP {res.http}/{res.codigo}")
        time.sleep(min(VISIBILIDADE_INTERVALO_S, max(0, prazo - time.monotonic())))
    raise RuntimeError(f"Evento {evento.id} sem visibilidade no outro MSP após {VISIBILIDADE_TIMEOUT_S} s")


def ler_registro(api, evento, conferir_ausencia=False):
    """Consulta o evento com uma identidade autorizada."""
    res = api.pedir(leitor_evento(evento), "GET", f"{ENDPOINT}/{evento.id}")
    if conferir_ausencia and res.ausente:
        return None
    return impressao(api.exigir_leitura(res, f"Consulta do evento {evento.id}"))


def vinculos(api, evento):
    """Percorre as páginas de correções vinculadas ao evento."""
    itens, bookmark = [], ""
    while True:
        parametros = urlencode({"referencia": evento.id, "tipo": CORRECAO, "bookmark": bookmark})
        corpo = api.ler(COMPRAS, f"{ENDPOINT}?{parametros}")
        itens.extend(i["eventoId"] for i in corpo["items"])
        seguinte = corpo["bookmark"]
        if not seguinte:
            return sorted(itens)
        exigir(seguinte != bookmark, "Paginação de correções sem avanço")
        bookmark = seguinte


def projecao_ok(evento, registro, estado):
    """Compara a projeção observada com a prevista."""
    nucleo = evento.corpo["nucleo"]
    pub = registro["nucleoPublico"]
    if evento.tipo == CORRECAO:
        return pub.get("campos") == sorted(nucleo["alteracoes"])
    if evento.tipo == RECEBIMENTO:
        campos = {k: nucleo[k] for k in ("medicamentoId", "lote", "quantidade", "validade", "fabricante")}
        return pub.get("itens") == [dict(campos, recebimentoId=evento.id)]
    if evento.tipo == CONFIRMACAO:
        remessa = estado.eventos[evento.corpo["envelope"]["referencias"][0]]
        return (pub.get("origem") == remessa.corpo["envelope"]["unidade"]
                and pub.get("itens") == remessa.corpo["nucleo"]["itens"])
    if evento.tipo in {ENVIO, DISPENSACAO, PERDA}:
        return pub.get("itens") == nucleo["itens"] and all(
            pub.get(k) == nucleo[k] for k in ("destino", "motivo") if k in nucleo
        )
    return True


def piloto_digests(api, evento, registro):
    """As fixtures deste runner usam chaves ASCII e valores JSON sem decimais."""
    pedido = {k: evento.corpo[k] for k in ("nucleo", "payload")}
    registros = []
    for original in (True, False):
        corpo = pedido if original else {**pedido, "payload": {"observacao": "Cópia de teste"}}
        res = api.pedir(COMPRAS, "POST", f"{ENDPOINT}/{evento.id}/verify", corpo)
        dados = api.exigir_leitura(res, "Verificação de hashes no piloto")
        esperado = {k: hash_hex(json_texto(v)) for k, v in corpo.items()}
        exigir(dados["payloadHash"]["confere"] is original and dados["nucleoHash"]["confere"] is True
               and (esperado["payload"] == registro["payloadHash"]) is original
               and esperado["nucleo"] == registro["nucleoHash"], "Hashes locais divergem da verificação da API")
        registros.append({"original": original, "calculado": esperado, "resultado": dados})
    return registros


def registro_planejado(execucao, rodada, semente, ordem, fixture):
    """Prepara o registro de resultado previsto no plano."""
    c, evento = fixture.cenario, fixture.alvo
    return {
        "execucao_id": execucao, "cenario_id": c.id, "rodada": rodada, "semente": semente,
        "ordem": ordem, "questao": c.id[:2], "classe": c.classe,
        "evento_id": evento.id, "operacao_id": evento.chave,
    }


def executar_ocorrencia(api, origens, autores, fixture, previsto, piloto, falha_ambiente=None):
    """Executa o cenário e reúne observações para classificação."""
    c, alvo = fixture.cenario, fixture.alvo
    sistema, msp, _, _, _ = PERFIS[alvo.identidade]
    leitor = leitor_evento(alvo)
    estado = Estado(fixture, [fixture.sonda] if fixture.sonda else [])
    esperado_antes = estado.esperado(fixture.preparo)
    esperado_depois = esperado_antes if c.recusa else estado.esperado([*fixture.preparo, alvo])
    pre = {"q": fixture.q, "m": fixture.m, "medicamento_id": fixture.medicamento,
           "paciente_sintetico": fixture.cpf, "validade": fixture.validade,
           "controle": c.controle, "estado_esperado_antes": esperado_antes,
           "estado_esperado_depois": esperado_depois, "leitor_evento": leitor,
           "preparacao": [e.id for e in fixture.preparo]}
    linha = dict.fromkeys(COLUNAS)
    linha.update(previsto, sistema=sistema, identidade=alvo.identidade, msp=msp,
                 unidade=alvo.corpo["envelope"]["unidade"], tipo_evento=c.tipo,
                 resultado_esperado=f"{c.recusa[0]}/{c.recusa[1]}" if c.recusa else "VALID",
                 intervencao_confirmada=False, estado_rodada="inconclusivo",
                 evidencia_id=f"{previsto['execucao_id']}:{c.id}:{previsto['rodada']}",
                 precondicoes=pre, mudanca_sql=None, registro_publico_antes=None,
                 registro_publico_depois=None, varreduras=[], estado_antes=None, estado_depois=None)
    api.pedidos = []
    final = None
    try:
        exigir(falha_ambiente is None, falha_ambiente)
        cadastrar_medicamento(api, fixture)
        recibos = {}
        for ev in fixture.preparo:
            _, recibo = publicar(api, origens, ev)
            exigir(recibo.valido(ev.chave, "event", ev.id),
                   f"Preparação {ev.tipo}/{ev.identidade} sem VALID: HTTP {recibo.http}/{recibo.codigo}/{recibo.commit}")
            aguardar_visibilidade(api, ev, recibo)
            recibos[ev.id] = recibo
        antes = estado.observar(api)
        linha["estado_antes"] = antes
        exigir(antes == esperado_antes, "Estado basal diverge da preparação planejada")
        linha["registro_publico_antes"] = ler_registro(api, alvo, conferir_ausencia=True)
        exigir(linha["registro_publico_antes"] is None, "ID alvo já existia antes da tentativa")
        if estado.ref:
            original = ler_registro(api, estado.ref)
            pre["referencia_antes"] = original
            exigir(confere_registro(estado.ref, original, recibos[estado.ref.id], autores)
                   and projecao_ok(estado.ref, original, estado), "Referência basal divergente da preparação")
        if c.tipo == CORRECAO:
            pre["vinculos_antes"] = vinculos(api, estado.ref)
            exigir(pre["vinculos_antes"] == [], "Alvo sintético já tem correção")

        def marcar_envio(enviado):
            """Registra se houve envio da intervenção."""
            linha["intervencao_confirmada"] = enviado

        post, final = publicar(api, origens, alvo, marcar_envio)
        linha.update(http_status=post.http, codigo_http=post.codigo, estado_commit=final.commit,
                     transacao_id=final.transacao,
                     codigo_validacao_fabric=(final.corpo or {}).get("validationCode"),
                     resultado_observado=final.commit or post.codigo)
        if final.commit == "VALID":
            aguardar_visibilidade(api, alvo, final)
        depois = estado.observar(api)
        linha["estado_depois"] = depois
        registro = ler_registro(api, alvo, conferir_ausencia=True)
        linha["registro_publico_depois"] = registro
        ausente = registro is None
        preservado = depois == antes
        efeito = (depois == esperado_depois and confere_registro(alvo, registro, final, autores)
                  and projecao_ok(alvo, registro, estado))

        if estado.ref:
            pre["referencia_depois"] = ler_registro(api, estado.ref)
            original_igual = pre["referencia_depois"] == pre["referencia_antes"]
            preservado = preservado and original_igual
            efeito = efeito and original_igual
            if c.tipo == CORRECAO:
                linha["original_preservado"] = original_igual
                pre["vinculos_depois"] = vinculos(api, estado.ref)
                preservado = preservado and pre["vinculos_depois"] == pre["vinculos_antes"]
                efeito = efeito and pre["vinculos_depois"] == [alvo.id]

        sonda_ok = True
        if fixture.sonda and (final.http, final.codigo) == c.recusa and ausente and preservado:
            _, recibo = publicar(api, origens, fixture.sonda)
            sonda_ok = None
            if recibo.commit == "VALID":
                aguardar_visibilidade(api, fixture.sonda, recibo)
                registro_sonda = ler_registro(api, fixture.sonda)
                estado_sonda = estado.observar(api)
                pre["sonda_destino"] = {"registro": registro_sonda, "estado": estado_sonda}
                sonda_ok = (confere_registro(fixture.sonda, registro_sonda, recibo, autores)
                            and projecao_ok(fixture.sonda, registro_sonda, estado)
                            and estado_sonda == estado.esperado([*fixture.preparo, fixture.sonda]))
            elif recibo.codigo in DOMINIO or recibo.commit == "INVALID":
                sonda_ok = False

        classificacao, bloqueada, falso_positivo, motivo = classificar(
            c, final, ausente, preservado, efeito, sonda_ok
        )
        linha.update(estado_rodada=classificacao, bloqueada=bloqueada, falso_positivo=falso_positivo,
                     motivo=motivo)
        if classificacao != "inconclusivo":
            linha["efeito_esperado_ok"] = (ausente and preservado and sonda_ok) if c.recusa else efeito
        if piloto and c.id == "Q2-C03-V" and efeito:
            pre["verificacao_hashes_piloto"] = piloto_digests(api, alvo, registro)
    except (RuntimeError, KeyError, TypeError, ValueError, OSError) as erro:
        linha.update(motivo=str(erro), estado_rodada="inconclusivo", bloqueada=None)
        if final and (
            final.commit == "INVALID" or (final.commit == "VALID" and c.recusa)
            or (final.codigo in DOMINIO and (final.http, final.codigo) != c.recusa)
        ):
            classe, bloqueada, falso_positivo, motivo = classificar(c, final, False, False, False)
            linha.update(estado_rodada=classe, bloqueada=bloqueada, falso_positivo=falso_positivo,
                         motivo=f"{motivo}. Coleta complementar: {erro}")
    linha["pedidos"] = api.pedidos
    return linha


def coletar(args):
    """Valida o ambiente e coleta os resultados das rodadas."""
    url = urlsplit(args.api)
    exigir(url.scheme == "http" and url.hostname in {"127.0.0.1", "localhost"}
           and not (url.username or url.password or url.path.rstrip("/") or url.query or url.fragment),
           "O executor usa somente a API HTTP local")
    with urlopen(args.api.rstrip("/") + "/health", timeout=3) as resposta:
        exigir(resposta.status == 200 and json.load(resposta)["status"] == "up", "API fora do ar")
    tokens, certificados, config = perfis(args.runtime, args.tokens or args.runtime / "api/tokens.json")
    exigir((url.port or 80) == config["port"], "Porta HTTP diverge da configuração do runtime")
    ambiente = metadados(RAIZ, args.runtime, args.evidencias_rede, config)
    revisao = comando("git", "-C", str(RAIZ), "rev-parse", "HEAD")
    # O protocolo não acompanha o código público; sem o arquivo, o hash fica nulo.
    desenho = RAIZ / "docs/experimento/03-desenho.md"
    protocolo_sha = hash_hex(desenho.read_text(encoding="utf-8")) if desenho.is_file() else None
    if not args.piloto:
        manifesto_piloto = ler_json(args.piloto_aprovado / "manifesto.json")
        exigir(manifesto_piloto["fase"] == "piloto" and manifesto_piloto["validado"]
               and manifesto_piloto["revisao_git"] == revisao and manifesto_piloto["protocolo_sha256"] == protocolo_sha
               and manifesto_piloto["ambiente"] == ambiente and manifesto_piloto["certificados"] == certificados,
               "A coleta principal exige piloto validado na mesma revisão e ambiente")
    inicio = datetime.now(timezone.utc)
    fase = "piloto" if args.piloto else "principal"
    execucao = args.execucao_id or f"q2q3-{fase}-{inicio:%Y%m%dT%H%M%SZ}-{uuid4().hex[:8]}"
    saida = RAIZ / "experimento" / "resultados" / execucao
    saida.mkdir(parents=True, exist_ok=False, mode=0o700)
    origens = Origens(saida)
    fixtures = []
    for rodada, semente, ordem, cenario in plano(1 if args.piloto else 30, args.piloto):
        f = Fixture(execucao, rodada, semente, cenario, inicio)
        fixtures.append((f, registro_planejado(execucao, rodada, semente, ordem, f)))
    manifesto = {
        "execucao_id": execucao, "fase": fase, "revisao_git": revisao,
        "protocolo": "docs/experimento/03-desenho.md", "protocolo_sha256": protocolo_sha,
        "inicio_utc": inicio.isoformat(), "ambiente": ambiente, "certificados": certificados,
        "piloto": str(args.piloto_aprovado) if args.piloto_aprovado else None,
        "parametros": {"semente_inicial": 20261004 if args.piloto else 20261005,
                       "rodadas_por_cenario": 1 if args.piloto else 30, "limite_http_por_identidade": 100,
                       "janela_limite_http_ms": 60000, "intervalo_conciliacao_ms": 1000,
                       "janela_conciliacao_ms": 30000, "delta_ms": None, "janela_ms": None,
                       "intervalo_visibilidade_ms": VISIBILIDADE_INTERVALO_S * 1000,
                       "janela_visibilidade_ms": VISIBILIDADE_TIMEOUT_S * 1000},
        "plano": [p for _, p in fixtures], "validado": False,
    }
    gravar_json(saida / "manifesto.json", manifesto)
    print(f"{fase}: {len(fixtures)} ocorrências em {saida}", flush=True)
    api = Api(args.api, tokens)
    falha_ambiente = None
    try:
        validar_catalogo(api, execucao)
    except (RuntimeError, KeyError) as erro:
        falha_ambiente = str(erro)
    manifesto["pedidos_catalogo_unidades"] = api.pedidos
    gravar_json(saida / "manifesto.json", manifesto)
    autores = {identidade: certificado["autor"] for identidade, certificado in certificados.items()}
    with (saida / "rodadas.csv").open("w", encoding="utf-8", newline="") as arquivo_csv, (
        saida / "evidencias.jsonl"
    ).open("w", encoding="utf-8") as arquivo_jsonl:
        csv.DictWriter(arquivo_csv, fieldnames=COLUNAS).writeheader()
        for numero, (fixture, previsto) in enumerate(fixtures, 1):
            linha = executar_ocorrencia(api, origens, autores, fixture, previsto, args.piloto, falha_ambiente)
            gravar_rodada(arquivo_csv, arquivo_jsonl, linha)
            if numero % 10 == 0 or linha["estado_rodada"] != "conforme":
                print(f"{numero}/{len(fixtures)} {fixture.cenario.id}: {linha['estado_rodada']}"
                      f" {linha['motivo'] or ''}", flush=True)
    evidencias = validar(saida, manifesto)
    resumo = metricas(evidencias, args.piloto)
    gravar_json(saida / "metricas.json", resumo)
    manifesto["validado"] = not args.piloto or (
        all(linha["estado_rodada"] != "inconclusivo" for linha in evidencias)
        and any(linha["precondicoes"].get("verificacao_hashes_piloto") for linha in evidencias)
    )
    manifesto["fim_utc"] = datetime.now(timezone.utc).isoformat()
    gravar_json(saida / "manifesto.json", manifesto)
    print(json_texto(resumo["geral"]), flush=True)
    return 0 if manifesto["validado"] else 1


def main():
    """Interpreta as opções e inicia o experimento."""
    parser = argparse.ArgumentParser(description=__doc__)
    modo = parser.add_mutually_exclusive_group(required=True)
    modo.add_argument("--piloto", action="store_true")
    modo.add_argument("--piloto-aprovado", type=Path)
    parser.add_argument("--execucao-id", help="Namespace inédito de até 80 caracteres")
    parser.add_argument("--api", default=os.environ.get("MEDLOG_API_URL", "http://127.0.0.1:3000"))
    parser.add_argument("--runtime", type=Path,
                        default=Path(os.environ.get("MEDLOG_RUNTIME_DIR", Path.home() / "medlog-runtime/ca")))
    parser.add_argument("--tokens", type=Path, default=os.environ.get("MEDLOG_API_TOKENS"))
    parser.add_argument("--evidencias-rede", type=Path,
                        default=Path(os.environ.get("MEDLOG_NETWORK_EVIDENCE", RAIZ / "evidencias/experimento/rede-ca")))
    args = parser.parse_args()
    if args.execucao_id and not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]{0,79}", args.execucao_id):
        parser.error("Formato inválido de --execucao-id.")
    try:
        return coletar(args)
    except (RuntimeError, OSError, ValueError, KeyError, subprocess.SubprocessError) as erro:
        print(f"Coleta indisponível: {erro}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
