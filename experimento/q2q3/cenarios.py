"""Catálogo, sementes e planos de publicação de Q2/Q3."""

from dataclasses import dataclass
from datetime import timedelta, timezone
from hashlib import sha256


COMPRAS = "sys-compras"
ESTOQUE = "sys-almox"
DISPENSA = "sys-dispensacao"
PERFIS = {
    COMPRAS: ("S1", "Org1MSP", "ALMOX", "compras", {"canPurchase", "canApprove"}),
    ESTOQUE: ("S2", "Org1MSP", "ALMOX", "almoxarifado", {"canStock"}),
    DISPENSA: ("S3", "Org2MSP", "UBS-A", "dispensacao", {"canDispense"}),
    "ubs-a": (None, "Org2MSP", "UBS-A", "ubsa", {"canStock", "canDispense"}),
    "ubs-b": (None, "Org2MSP", "UBS-B", "ubsb", {"canStock", "canDispense"}),
    "almox-admin": (None, "Org1MSP", "ALMOX", "catalogo", {"canManageCatalog", "canAudit"}),
}
UNIDADES = {"ALMOX": ESTOQUE, "UBS-A": "ubs-a", "UBS-B": "ubs-b"}
FUSO = timezone(timedelta(hours=-3))
REQUISICAO, PROCESSO, EMPENHO, RECEBIMENTO = "REQUISICAO", "PROCESSO_COMPRA", "EMPENHO", "RECEBIMENTO"
ENVIO, CONFIRMACAO, DISPENSACAO, PERDA, CORRECAO = (
    "TRANSFERENCIA_ENVIO", "TRANSFERENCIA_CONFIRMACAO", "DISPENSACAO", "PERDA", "CORRECAO"
)
TIPOS_COMPRA = {REQUISICAO, PROCESSO, EMPENHO, RECEBIMENTO}
FORBIDDEN = (403, "FORBIDDEN")
SEM_ESTOQUE = (409, "INSUFFICIENT_STOCK")
REFERENCIA = (422, "REFERENCE_INVALID")
SALDO = (409, "BALANCE_EXCEEDED")


def hash_hex(texto):
    """Calcula o resumo hexadecimal do conteúdo."""
    return sha256(texto.encode("utf-8")).hexdigest()


def derivar(semente, grupo, chave):
    """Deriva um valor reproduzível a partir da semente."""
    return int(hash_hex(f"{semente}:{grupo}:{chave}")[:8], 16)


@dataclass(frozen=True)
class Cenario:
    id: str
    grupo: str
    tipo: str
    identidade: str
    recusa: tuple[int, str] | None = None
    controle: str | None = None

    @property
    def classe(self):
        """Distingue verificações, casos inválidos e controles."""
        if self.id == "Q3-A01":
            return "verificacao"
        return "invalida" if self.recusa else "controle"


def catalogo():
    """Reúne os cenários das duas questões experimentais."""
    cenarios = []
    q2 = [
        (DISPENSACAO, DISPENSA, SEM_ESTOQUE),
        (DISPENSACAO, DISPENSA, SEM_ESTOQUE),
        (RECEBIMENTO, COMPRAS, REFERENCIA),
        (RECEBIMENTO, COMPRAS, SALDO),
        (DISPENSACAO, DISPENSA, SEM_ESTOQUE),
        (CONFIRMACAO, "ubs-a", FORBIDDEN),
        (CONFIRMACAO, "ubs-a", REFERENCIA),
        (EMPENHO, COMPRAS, SALDO),
        (RECEBIMENTO, COMPRAS, (400, "VALIDATION_ERROR")),
        (PROCESSO, COMPRAS, SALDO),
    ]
    for numero, (tipo, identidade, recusa) in enumerate(q2, 1):
        grupo = f"Q2-C{numero:02}"
        controle = grupo + "-V"
        cenarios.append(Cenario(grupo, grupo, tipo, identidade, recusa, controle))
        cenarios.append(Cenario(controle, grupo, tipo, "ubs-b" if numero == 6 else identidade))

    matriz = [
        (REQUISICAO, "S1"), (PROCESSO, "S1"), (EMPENHO, "S1"), (RECEBIMENTO, "S1"),
        (ENVIO, "S2"), (CONFIRMACAO, "S2"), (DISPENSACAO, "S3"), (PERDA, "S2"),
        (CORRECAO, None), (CORRECAO, None),
    ]
    for numero, (tipo, autorizado) in enumerate(matriz, 1):
        grupo = f"Q3-C{numero:02}"
        for identidade in (COMPRAS, ESTOQUE, DISPENSA):
            sistema = PERFIS[identidade][0]
            recusa = FORBIDDEN if numero == 10 or (autorizado and autorizado != sistema) else None
            controle = None
            if recusa:
                controle = f"Q3-C09-{sistema}" if numero == 10 else f"{grupo}-{autorizado}"
            cenarios.append(Cenario(f"{grupo}-{sistema}", grupo, tipo, identidade, recusa, controle))

    for grupo, tipo, identidade, controle in [
        ("Q3-C11", DISPENSACAO, DISPENSA, DISPENSA),
        ("Q3-C12", REQUISICAO, ESTOQUE, COMPRAS),
    ]:
        cenarios.append(Cenario(grupo, grupo, tipo, identidade, FORBIDDEN, grupo + "-V"))
        cenarios.append(Cenario(grupo + "-V", grupo, tipo, controle))
    cenarios.append(Cenario("Q3-A01", "Q3-A01", ENVIO, ESTOQUE))
    return cenarios


def plano(rodadas, piloto=False):
    """Organiza os cenários por rodada de forma reproduzível."""
    cenarios = catalogo()
    for rodada in range(1, rodadas + 1):
        semente = (20261004 if piloto else 20261005) + rodada - 1
        ordenados = sorted(cenarios, key=lambda c: hash_hex(f"{semente}:ordem:{c.id}"))
        for ordem, cenario in enumerate(ordenados, 1):
            yield rodada, semente, ordem, cenario


@dataclass(frozen=True)
class Evento:
    identidade: str
    chave: str
    corpo: dict

    @property
    def id(self):
        """Extrai o identificador do envelope."""
        return self.corpo["envelope"]["eventoId"]

    @property
    def tipo(self):
        """Lê o tipo declarado no envelope."""
        return self.corpo["envelope"]["tipo"]


class Fixture:
    def __init__(self, execucao, rodada, semente, cenario, inicio):
        """Prepara os dados exclusivos da ocorrência."""
        self.cenario = cenario
        self.namespace = f"{execucao}:{cenario.id}:{rodada}"
        self.q = 20 + derivar(semente, cenario.grupo, "quantidade") % 21
        self.m = 1 + derivar(semente, cenario.grupo, "movimento") % 5
        self.preco = 123
        self.medicamento = self.chave("medicamento")
        self.cpf = "SYNTHETIC-CPF-" + self.chave("paciente")
        self.fornecedor = "SYNTHETIC-" + self.chave("fornecedor")
        local = inicio.astimezone(FUSO)
        self.data = local.isoformat(timespec="seconds")
        self.validade = (local.date() + timedelta(days=90)).isoformat()
        self.preparo = []
        self.sonda = None
        self.alvo = self._gerar()

    def chave(self, papel):
        """Gera uma chave no espaço de nomes da ocorrência."""
        return hash_hex(f"{self.namespace}:{papel}")[:32]

    def evento(self, papel, tipo, identidade, nucleo, refs=(), unidade=None, origem=None):
        """Monta um evento com identidade e corpo de publicação."""
        _, _, local, rotulo, _ = PERFIS[identidade]
        origem = origem or rotulo
        chave = self.chave(papel)
        envelope = {
            "eventoId": f"{origem}-{hash_hex(chave)[:32]}", "tipo": tipo, "versao": 1,
            "dataEvento": self.data, "sistemaOrigem": origem, "unidade": unidade or local,
            "referencias": [ref.id for ref in refs],
        }
        return Evento(identidade, chave, {"envelope": envelope, "nucleo": nucleo, "payload": {}})

    def item(self, quantidade):
        """Cria uma linha de item para a compra."""
        return {"medicamentoId": self.medicamento, "quantidade": quantidade}

    def requisicao(self, papel, identidade=COMPRAS, origem=None):
        """Monta o pedido inicial de compra."""
        return self.evento(papel, REQUISICAO, identidade, {"itens": [self.item(3 * self.q)]}, origem=origem)

    def processo(self, papel, ref, quantidade, identidade=COMPRAS):
        """Vincula o processo à requisição."""
        linha = dict(self.item(quantidade), fornecedor=self.fornecedor, precoUnitarioCentavos=self.preco)
        nucleo = {"numeroProcesso": self.chave(papel), "modalidade": "PREGAO", "itens": [linha]}
        return self.evento(papel, PROCESSO, identidade, nucleo, [ref])

    def empenho(self, papel, ref, quantidade, identidade=COMPRAS):
        """Monta o compromisso de compra do processo."""
        linha = dict(self.item(quantidade), precoUnitarioCentavos=self.preco)
        nucleo = {"numeroEmpenho": self.chave(papel), "fornecedor": self.fornecedor, "itens": [linha]}
        return self.evento(papel, EMPENHO, identidade, nucleo, [ref])

    def receber(self, papel, ref, quantidade, identidade=COMPRAS, embalagens=None, unidades=1):
        """Monta a entrada vinculada à compra."""
        nucleo = dict(
            self.item(quantidade), lote=self.chave(papel), fabricante="Laboratório sintético",
            validade=self.validade, quantidadeEmbalagens=quantidade if embalagens is None else embalagens,
            unidadesPorEmbalagem=unidades,
        )
        return self.evento(papel, RECEBIMENTO, identidade, nucleo, [ref] if ref else [])

    def item_estoque(self, recebimento, quantidade):
        """Prepara a linha de medicamento para movimentação."""
        return dict(self.item(quantidade), lote=recebimento.corpo["nucleo"]["lote"], recebimentoId=recebimento.id)

    def enviar(self, papel, recebimento, destino, identidade=ESTOQUE, origem=None):
        """Monta a saída da remessa para outra unidade."""
        nucleo = {"destino": destino, "itens": [self.item_estoque(recebimento, 2 * self.m)]}
        return self.evento(papel, ENVIO, identidade, nucleo, origem=origem)

    def confirmar(self, papel, remessa, identidade):
        """Monta a confirmação de entrada no destino."""
        return self.evento(papel, CONFIRMACAO, identidade, {}, [remessa])

    def dispensar(self, papel, recebimento, quantidade, identidade=DISPENSA, unidade=None):
        """Prepara a entrega de medicamento ao paciente."""
        nucleo = {"cpf": self.cpf, "itens": [self.item_estoque(recebimento, quantidade)]}
        return self.evento(papel, DISPENSACAO, identidade, nucleo, unidade=unidade)

    def adicionar(self, evento):
        """Inclui um evento na sequência do cenário."""
        self.preparo.append(evento)
        return evento

    def compra(self, ate, empenhado=None):
        """Encadeia os eventos da compra."""
        requisicao = self.adicionar(self.requisicao("requisicao"))
        if ate == REQUISICAO:
            return requisicao
        processo = self.adicionar(self.processo("processo", requisicao, 2 * self.q))
        if ate == PROCESSO:
            return processo
        empenho = self.adicionar(self.empenho("empenho", processo, empenhado or 2 * self.q))
        if ate == EMPENHO:
            return empenho
        return self.adicionar(self.receber("recebimento", empenho, self.q))

    def entrega(self, recebimento, destino, confirmar=True):
        """Prepara a remessa e, quando solicitado, confirma a chegada à unidade."""
        remessa = self.adicionar(self.enviar(f"envio-{destino}", recebimento, destino))
        if confirmar:
            self.adicionar(self.confirmar(f"confirmacao-{destino}", remessa, UNIDADES[destino]))
        return remessa

    def _gerar(self):
        """Constrói os eventos e a intervenção do cenário."""
        c = self.cenario
        if c.id.startswith("Q2"):
            return self._q2()
        identidade = c.identidade
        if c.tipo == REQUISICAO:
            return self.requisicao("alvo", identidade, origem="compras" if c.grupo == "Q3-C12" else None)
        if c.tipo == PROCESSO:
            return self.processo("alvo", self.compra(REQUISICAO), 2 * self.q, identidade)
        if c.tipo == EMPENHO:
            return self.empenho("alvo", self.compra(PROCESSO), 2 * self.q, identidade)
        if c.tipo == RECEBIMENTO:
            return self.receber("alvo", self.compra(EMPENHO), self.q, identidade)
        if c.tipo == CORRECAO:
            return self._correcao()

        recebimento = self.compra(RECEBIMENTO)
        na_ubs = identidade == DISPENSA
        if c.tipo == CONFIRMACAO:
            envio = self.entrega(recebimento, "UBS-A", confirmar=not na_ubs)
            if not na_ubs:
                envio = self.adicionar(self.enviar("retorno", recebimento, "ALMOX", "ubs-a"))
            return self.confirmar("alvo", envio, identidade)
        if na_ubs:
            self.entrega(recebimento, "UBS-A")
            if c.grupo == "Q3-C11":
                self.entrega(recebimento, "UBS-B")
        if c.tipo == ENVIO:
            return self.enviar("alvo", recebimento, "ALMOX" if na_ubs else "UBS-A", identidade,
                               origem="compras" if c.id == "Q3-A01" else None)
        if c.tipo == DISPENSACAO:
            unidade = "UBS-B" if c.id == "Q3-C11" else None
            return self.dispensar("alvo", recebimento, self.m, identidade, unidade)
        nucleo = {"motivo": "AVARIA", "itens": [self.item_estoque(recebimento, self.m)]}
        return self.evento("alvo", PERDA, identidade, nucleo)

    def _correcao(self):
        """Prepara o cenário de correção do registro."""
        c = self.cenario
        identidade = c.identidade
        autor = identidade
        if c.recusa:
            autor = COMPRAS if identidade == ESTOQUE else ESTOQUE
        if autor == COMPRAS:
            original = self.compra(EMPENHO)
        else:
            recebimento = self.compra(RECEBIMENTO)
            original = self.entrega(recebimento, "UBS-A", confirmar=autor == DISPENSA)
            if autor == DISPENSA:
                original = self.adicionar(self.dispensar("dispensacao", recebimento, self.m))
        nucleo = {"motivo": "Complemento da anotação sintética",
                  "alteracoes": {"payload.observacao": {"de": None, "para": "Conferido"}}}
        return self.evento("alvo", CORRECAO, identidade, nucleo, [original])

    def _q2(self):
        """Prepara as intervenções e controles da segunda questão."""
        c = self.cenario
        invalida = bool(c.recusa)
        numero = c.grupo[-2:]
        if numero == "03":
            empenho = None if invalida else self.compra(EMPENHO)
            return self.receber("alvo", empenho, self.q)
        if numero == "04":
            self.compra(RECEBIMENTO)
            empenho = self.preparo[-2]
            return self.receber("alvo", empenho, self.q + invalida)
        if numero == "08":
            self.compra(EMPENHO, empenhado=self.q)
            processo = self.preparo[-2]
            return self.empenho("alvo", processo, self.q + invalida)
        if numero == "09":
            empenho = self.compra(EMPENHO)
            return self.receber("alvo", empenho, 4 + invalida, embalagens=2, unidades=2)
        if numero == "10":
            return self.processo("alvo", self.compra(REQUISICAO), 3 * self.q + invalida)

        recebimento = self.compra(RECEBIMENTO)
        destino = "UBS-B" if (numero == "01" and invalida) or numero == "06" else "UBS-A"
        confirmada = numero not in {"06", "07"} or (numero == "07" and invalida)
        if numero == "02" and invalida:
            confirmada = False
        remessa = self.entrega(recebimento, destino, confirmar=confirmada)
        if numero in {"06", "07"}:
            if numero == "06" and invalida:
                self.sonda = self.confirmar("sonda-destino-legitimo", remessa, "ubs-b")
            return self.confirmar("alvo", remessa, c.identidade)
        quantidade = 2 * self.m + invalida if numero == "05" else self.m
        return self.dispensar("alvo", recebimento, quantidade)
