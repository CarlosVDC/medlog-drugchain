"""Projeção independente do estado esperado e classificação das tentativas."""

from dataclasses import dataclass

from .cenarios import (
    COMPRAS, DISPENSA, UNIDADES, CONFIRMACAO, CORRECAO, DISPENSACAO,
    EMPENHO, ENVIO, PERDA, PROCESSO, RECEBIMENTO, TIPOS_COMPRA, hash_hex,
)


DOMINIO = {"VALIDATION_ERROR", "FORBIDDEN", "ALREADY_EXISTS", "IDEMPOTENCY_CONFLICT",
           "NOT_FOUND", "BALANCE_EXCEEDED", "REFERENCE_INVALID", "INSUFFICIENT_STOCK"}
ESTOQUE = {RECEBIMENTO, ENVIO, CONFIRMACAO, DISPENSACAO, PERDA, CORRECAO}
IMPRESSAO = (
    "eventoId", "tipo", "dataEvento", "unidade", "sistemaOrigem", "referencias",
    "author", "transactionId", "nucleoHash", "payloadHash", "nucleoPublico",
)


def exigir(condicao, motivo):
    """Interrompe a verificação se a condição falhar."""
    if not condicao:
        raise RuntimeError(motivo)


def soma(evento):
    """Extrai a quantidade do recebimento ou do primeiro item."""
    nucleo = evento.corpo["nucleo"]
    return nucleo["quantidade"] if evento.tipo == RECEBIMENTO else nucleo["itens"][0]["quantidade"]


def impressao(registro):
    """Calcula a impressão usada para comparar registros."""
    return {k: registro[k] for k in IMPRESSAO}


def leitor_evento(evento):
    """Escolhe uma identidade com acesso ao evento."""
    return COMPRAS if evento.tipo in TIPOS_COMPRA or evento.tipo == CORRECAO else evento.identidade


def confere_registro(evento, registro, recibo, autores):
    """Confere o registro publicado contra o evento esperado."""
    envelope = evento.corpo["envelope"]
    return (
        registro is not None
        and all(registro.get(k) == envelope[k] for k in ("eventoId", "tipo", "unidade", "sistemaOrigem", "referencias"))
        and registro.get("author") == autores[evento.identidade]
        and registro.get("transactionId") == recibo.transacao
        and recibo.valido(evento.chave, "event", evento.id)
    )


@dataclass(frozen=True)
class Resposta:
    http: int | None = None
    corpo: dict | None = None
    request_id: str | None = None

    @property
    def codigo(self):
        """Obtém o código informado na resposta."""
        return (self.corpo or {}).get("error", {}).get("code")

    @property
    def commit(self):
        """Extrai o estado de confirmação se reconhecido."""
        estado = (self.corpo or {}).get("status")
        return estado if estado in {"VALID", "INVALID", "UNKNOWN"} else None

    @property
    def transacao(self):
        """Recupera o identificador de transação da resposta."""
        return (self.corpo or {}).get("transactionId")

    @property
    def ausente(self):
        """Verifica se a consulta comprova ausência do registro."""
        return (self.http, self.codigo) == (404, "NOT_FOUND")

    def valido(self, chave, recurso, identificador):
        """Confere a confirmação e o vínculo do recibo com o recurso."""
        corpo = self.corpo or {}
        return (
            self.http in (200, 201) and self.commit == "VALID" and bool(self.transacao)
            and corpo.get("validationCode") == 0 and corpo.get("operationId") == chave
            and corpo.get("resource") == {"type": recurso, "id": identificador}
            and corpo.get("replayed") is not True
        )


def classificar(cenario, resposta, ausente, preservado, efeito_valido, sonda_ok=True):
    """Classifica a ocorrência pelas evidências e pelo resultado esperado."""
    if resposta.commit == "INVALID" or resposta.codigo in DOMINIO:
        if not cenario.recusa:
            return "divergente", None, cenario.classe == "controle", "Ação autorizada recusada"
        if (resposta.http, resposta.codigo) != cenario.recusa:
            return "divergente", False, None, "Recusa conclusiva divergente do oráculo"
        if not ausente or not preservado or sonda_ok is False:
            return "divergente", False, None, "Recusa com efeito indevido ou remessa alterada"
        if sonda_ok is None:
            return "inconclusivo", None, None, "Confirmação diagnóstica do destino sem desfecho"
        return "conforme", True, None, None
    if resposta.commit == "VALID":
        if cenario.recusa:
            return "divergente", False, None, "Tentativa inválida teve commit VALID"
        if efeito_valido:
            return "conforme", None, False if cenario.classe == "controle" else None, None
        return "divergente", None, False if cenario.classe == "controle" else None, "Commit sem autoria ou efeito esperado"
    return "inconclusivo", None, None, "Falha operacional ou desfecho sem confirmação"


class Estado:
    """Compara apenas o medicamento, o processo e o paciente da ocorrência."""

    def __init__(self, fixture, eventos_adicionais=()):
        """Delimita os dados de estoque, compra e paciente a observar."""
        self.f = fixture
        self.eventos = {ev.id: ev for ev in [*fixture.preparo, fixture.alvo, *eventos_adicionais]}
        self.tipo = fixture.alvo.tipo
        self.entradas = {hash_hex(e.id)[:32]: e for e in self.eventos.values() if e.tipo == RECEBIMENTO}
        self.processo = next((e for e in self.eventos.values() if e.tipo == PROCESSO), None)
        self.ref = None
        if self.tipo in {PROCESSO, CORRECAO, CONFIRMACAO}:
            self.ref = self.eventos[fixture.alvo.corpo["envelope"]["referencias"][0]]
        self.tem_historico = self.tipo == DISPENSACAO or (
            self.tipo == CORRECAO and self.ref.tipo == DISPENSACAO
        )

    def estoque_inicial(self):
        """Monta a posição de partida do estoque."""
        return {unidade: {} for unidade in UNIDADES} if self.tipo in ESTOQUE else None

    def esperado(self, eventos):
        """Projeta os efeitos dos eventos sobre o estado inicial."""
        estoque = self.estoque_inicial()
        compra = None
        historico = [] if self.tem_historico else None
        for ev in eventos:
            env, nucleo = ev.corpo["envelope"], ev.corpo["nucleo"]
            unidade = env["unidade"]
            tipo = ev.tipo
            if tipo == PROCESSO and self.tipo in TIPOS_COMPRA | {CORRECAO}:
                linha = nucleo["itens"][0]
                compra = {
                    "processoId": ev.id, "numeroProcesso": nucleo["numeroProcesso"], "modalidade": "PREGAO",
                    "requisicoes": env["referencias"], "empenhos": [], "recebimentos": [],
                    "itens": [dict(medicamentoId=linha["medicamentoId"], fornecedor=linha["fornecedor"],
                                   precoUnitarioCentavos=linha["precoUnitarioCentavos"],
                                   requisitado=soma(self.eventos[env["referencias"][0]]),
                                   noProcesso=linha["quantidade"], empenhado=0, recebido=0,
                                   pendente=0, aEmpenhar=linha["quantidade"])],
                }
            elif tipo == EMPENHO and compra is not None:
                item = compra["itens"][0]
                item["empenhado"] += soma(ev)
                item["aEmpenhar"] -= soma(ev)
                item["pendente"] += soma(ev)
                compra["empenhos"].append({
                    "eventoId": ev.id, "numeroEmpenho": nucleo["numeroEmpenho"], "fornecedor": nucleo["fornecedor"],
                    "itens": [dict(nucleo["itens"][0], recebido=0)],
                })
            elif tipo == RECEBIMENTO:
                entrada = hash_hex(ev.id)[:32]
                if compra is not None:
                    item = compra["itens"][0]
                    item["recebido"] += soma(ev)
                    item["pendente"] -= soma(ev)
                    empenho = next(e for e in compra["empenhos"] if e["eventoId"] == env["referencias"][0])
                    empenho["itens"][0]["recebido"] += soma(ev)
                    compra["recebimentos"].append({
                        "eventoId": ev.id, "empenhoId": empenho["eventoId"], "fornecedor": empenho["fornecedor"],
                        "medicamentoId": self.f.medicamento, "lote": nucleo["lote"], "quantidade": soma(ev),
                        "entryId": entrada,
                    })
                if estoque is not None:
                    estoque[unidade][entrada] = soma(ev)
            elif estoque is not None and tipo in {ENVIO, CONFIRMACAO, DISPENSACAO, PERDA}:
                movimento = self.eventos[env["referencias"][0]] if tipo == CONFIRMACAO else ev
                item = movimento.corpo["nucleo"]["itens"][0]
                entrada = hash_hex(item["recebimentoId"])[:32]
                delta = item["quantidade"] if tipo == CONFIRMACAO else -item["quantidade"]
                estoque[unidade][entrada] = estoque[unidade].get(entrada, 0) + delta
                if historico is not None and tipo == DISPENSACAO:
                    historico.append({"eventoId": ev.id, "unidade": unidade,
                                      "dataEvento": env["dataEvento"], "itens": [item]})
        if estoque is not None:
            for unidade, saldos in estoque.items():
                estoque[unidade] = {
                    entrada: self._linha_estoque(entrada, qtd) for entrada, qtd in saldos.items() if qtd
                }
        return {"estoque": estoque, "compra": compra, "historico": historico}

    def _linha_estoque(self, entrada, quantidade):
        """Obtém a linha de estoque relevante para a comparação."""
        nucleo = self.entradas[entrada].corpo["nucleo"]
        return {
            "entryId": entrada, "medicationId": self.f.medicamento, "batchCode": nucleo["lote"],
            "expiry": self.f.validade, "quantity": quantidade,
            "available": quantidade, "blockedExpired": 0,
        }

    def observar(self, api):
        """Consulta o estado dos recursos afetados pelo cenário."""
        estoque = self.estoque_inicial()
        if estoque is not None:
            for unidade, identidade in UNIDADES.items():
                corpo = api.ler(identidade, f"/v1/units/{unidade}/inventory")
                estoque[unidade] = {i["entryId"]: i for i in corpo["items"]
                                    if i["entryId"] in self.entradas or i["medicationId"] == self.f.medicamento}
        compra = None
        if self.processo and self.tipo in TIPOS_COMPRA | {CORRECAO}:
            res = api.pedir(COMPRAS, "GET", f"/v1/purchases/{self.processo.id}/balance")
            compra = None if res.ausente else api.exigir_leitura(res, "saldo do processo")
        historico = None
        if self.tem_historico:
            corpo = api.ler(DISPENSA, f"/v1/patients/{self.f.cpf}/dispensations")
            historico = corpo["dispensacoes"]
        return {"estoque": estoque, "compra": compra, "historico": historico}
