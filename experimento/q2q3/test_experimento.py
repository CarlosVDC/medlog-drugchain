import csv
from datetime import datetime, timezone
from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock, patch

from .api import Api, Origens
from .cenarios import COMPRAS, DISPENSA, ESTOQUE, Fixture, catalogo, derivar, hash_hex, plano
from .executar import aguardar_visibilidade, executar_ocorrencia, registro_planejado
from .oraculos import Estado, Resposta, classificar, confere_registro
from .saidas import COLUNAS, gravar_rodada, resumir, validar


INICIO = datetime(2026, 11, 24, 1, 30, tzinfo=timezone.utc)
CENARIOS = {c.id: c for c in catalogo()}


def fixture(cenario):
    """Monta os dados de teste de uma ocorrência."""
    return Fixture("teste", 1, 20261005, CENARIOS[cenario], INICIO)


def estoque_total(estado, unidade):
    """Soma as quantidades em estoque do cenário."""
    return sum(item["available"] for item in estado["estoque"][unidade].values())


class GeradorTest(unittest.TestCase):
    def test_plano_reproduzivel_e_pareado(self):
        """Confere a reprodução do plano e o pareamento dos controles."""
        previsto = list(plano(30))
        self.assertEqual(len(previsto), 55 * 30)
        self.assertEqual({c.id for r, s, o, c in previsto if r == 1}, set(CENARIOS))
        primeira = [c.id for r, s, o, c in previsto if r == 1]
        self.assertEqual(primeira, sorted(primeira, key=lambda i: hash_hex(f"20261005:ordem:{i}")))
        self.assertEqual({s for _, s, _, _ in previsto}, set(range(20261005, 20261035)))
        self.assertEqual(next(plano(1, piloto=True))[1], 20261004)
        medicamentos, eventos, chaves, pacientes = set(), set(), set(), set()
        for r, s, o, c in previsto:
            f = Fixture("teste", r, s, c, INICIO)
            self.assertEqual(f.q, 20 + derivar(s, c.grupo, "quantidade") % 21)
            self.assertEqual(f.m, 1 + derivar(s, c.grupo, "movimento") % 5)
            self.assertEqual(f.validade, "2027-02-21")
            if c.controle:
                v = Fixture("teste", r, s, CENARIOS[c.controle], INICIO)
                if c.grupo == v.cenario.grupo:
                    self.assertEqual((f.q, f.m), (v.q, v.m))
                self.assertIsNone(v.cenario.recusa)
            self.assertNotIn(f.medicamento, medicamentos)
            self.assertNotIn(f.cpf, pacientes)
            medicamentos.add(f.medicamento)
            pacientes.add(f.cpf)
            vistos = set()
            for ev in [*f.preparo, f.alvo, *([f.sonda] if f.sonda else [])]:
                e = ev.corpo["envelope"]
                self.assertTrue(set(e["referencias"]) <= vistos)
                self.assertEqual(ev.id, f"{e['sistemaOrigem']}-{hash_hex(ev.chave)[:32]}")
                self.assertNotIn(ev.id, eventos)
                self.assertNotIn(ev.chave, chaves)
                vistos.add(ev.id)
                eventos.add(ev.id)
                chaves.add(ev.chave)

    def test_q2_oraculos_e_precondicoes(self):
        """Confere as condições iniciais e as previsões dos cenários de estoque."""
        esperados = [
            (409, "INSUFFICIENT_STOCK"), (409, "INSUFFICIENT_STOCK"),
            (422, "REFERENCE_INVALID"), (409, "BALANCE_EXCEEDED"),
            (409, "INSUFFICIENT_STOCK"), (403, "FORBIDDEN"), (422, "REFERENCE_INVALID"),
            (409, "BALANCE_EXCEEDED"), (400, "VALIDATION_ERROR"), (409, "BALANCE_EXCEEDED"),
        ]
        for i, recusa in enumerate(esperados, 1):
            f = fixture(f"Q2-C{i:02}")
            self.assertEqual(f.cenario.recusa, recusa)
        for i, esperado in [(1, (0, "B")), (2, (0, None)), (5, (1, "A"))]:
            f = fixture(f"Q2-C{i:02}")
            antes = Estado(f).esperado(f.preparo)
            self.assertEqual(estoque_total(antes, "UBS-A"), 2 * f.m * esperado[0])
            self.assertEqual(estoque_total(antes, "UBS-B"), 2 * f.m if esperado[1] == "B" else 0)
        f = fixture("Q2-C03")
        self.assertEqual(f.preparo, [])
        self.assertEqual(f.alvo.corpo["envelope"]["referencias"], [])
        f = fixture("Q2-C04")
        saldo = Estado(f).esperado(f.preparo)["compra"]["itens"][0]
        self.assertEqual(saldo["pendente"], f.q)
        self.assertEqual(f.alvo.corpo["nucleo"]["quantidade"], f.q + 1)
        f = fixture("Q2-C06")
        self.assertEqual(f.sonda.identidade, "ubs-b")
        self.assertEqual(f.sonda.corpo["envelope"]["referencias"], f.alvo.corpo["envelope"]["referencias"])
        modelador = Estado(f, [f.sonda])
        self.assertEqual(estoque_total(modelador.esperado(f.preparo), "UBS-B"), 0)
        self.assertEqual(estoque_total(modelador.esperado([*f.preparo, f.sonda]), "UBS-B"), 2 * f.m)
        f = fixture("Q2-C07")
        self.assertNotEqual(f.alvo.chave, f.preparo[-1].chave)
        self.assertEqual(f.alvo.corpo["envelope"]["referencias"], f.preparo[-1].corpo["envelope"]["referencias"])
        f = fixture("Q2-C08")
        linha = Estado(f).esperado(f.preparo)["compra"]["itens"][0]
        self.assertEqual(linha["aEmpenhar"], f.q)
        self.assertEqual(f.alvo.corpo["nucleo"]["itens"][0]["quantidade"], f.q + 1)
        f = fixture("Q2-C09")
        nucleo = f.alvo.corpo["nucleo"]
        self.assertEqual((nucleo["quantidadeEmbalagens"], nucleo["unidadesPorEmbalagem"], nucleo["quantidade"]), (2, 2, 5))
        f = fixture("Q2-C10")
        self.assertEqual(f.alvo.corpo["nucleo"]["itens"][0]["quantidade"], 3 * f.q + 1)

    def test_q3_matriz_autoria_e_unidade(self):
        """Testa as combinações de autoria e unidade."""
        for i, permitido in enumerate([1, 1, 1, 1, 2, 2, 3, 2, None, None], 1):
            for sistema in (1, 2, 3):
                c = CENARIOS[f"Q3-C{i:02}-S{sistema}"]
                recusa = (403, "FORBIDDEN") if i == 10 or (i < 9 and permitido != sistema) else None
                self.assertEqual(c.recusa, recusa)
        for sistema, autorizada, alheia in [(1, COMPRAS, ESTOQUE), (2, ESTOQUE, COMPRAS), (3, DISPENSA, ESTOQUE)]:
            self.assertEqual(Estado(fixture(f"Q3-C09-S{sistema}")).ref.identidade, autorizada)
            self.assertEqual(Estado(fixture(f"Q3-C10-S{sistema}")).ref.identidade, alheia)
        f = fixture("Q3-C06-S2")
        self.assertEqual((Estado(f).ref.identidade, Estado(f).ref.corpo["nucleo"]["destino"]), ("ubs-a", "ALMOX"))
        f = fixture("Q3-C11")
        antes = Estado(f).esperado(f.preparo)
        self.assertEqual(estoque_total(antes, "UBS-A"), estoque_total(antes, "UBS-B"))
        self.assertEqual(f.alvo.corpo["envelope"]["unidade"], "UBS-B")
        for c in ("Q3-C12", "Q3-A01"):
            alvo = fixture(c).alvo
            self.assertEqual((alvo.identidade, alvo.corpo["envelope"]["sistemaOrigem"]), (ESTOQUE, "compras"))

    def test_publicacao_rele_de_sqlite_por_sistema(self):
        """Confere a releitura do banco de cada sistema antes da publicação."""
        with tempfile.TemporaryDirectory() as tmp:
            origens = Origens(Path(tmp))
            f = fixture("Q2-C01")
            for ev in [*f.preparo, f.alvo]:
                self.assertEqual(origens.carregar(ev), ev.corpo)
            self.assertEqual(sorted(p.name for p in Path(tmp).glob("*")), ["s1.sqlite", "s2.sqlite", "s3.sqlite"])


class OraculosTest(unittest.TestCase):
    def test_recusa_exata_ausencia_preservacao_e_sonda(self):
        """Verifica recusa, ausência do evento e preservação do estado com sonda."""
        c = CENARIOS["Q2-C06"]
        r = Resposta(403, {"error": {"code": "FORBIDDEN"}})
        self.assertEqual(classificar(c, r, True, True, False)[:2], ("conforme", True))
        for ausente, igual, sonda in [(False, True, True), (True, False, True), (True, True, False)]:
            self.assertEqual(classificar(c, r, ausente, igual, False, sonda)[:2], ("divergente", False))
        self.assertEqual(classificar(c, r, True, True, False, None)[:2], ("inconclusivo", None))

    def test_contraexemplos_inconclusivos_e_controles(self):
        """Testa a distinção entre contraexemplos, resultados inconclusivos e controles."""
        c = CENARIOS["Q2-C06"]
        v = CENARIOS[c.controle]
        proibido = Resposta(403, {"error": {"code": "FORBIDDEN"}})
        self.assertEqual(classificar(v, proibido, True, True, False)[:3], ("divergente", None, True))
        valido = Resposta(201, {"status": "VALID"})
        self.assertEqual(classificar(c, valido, False, False, False)[:2], ("divergente", False))
        self.assertEqual(classificar(v, valido, False, False, False)[:3], ("divergente", None, False))
        self.assertEqual(classificar(v, valido, False, False, True)[:3], ("conforme", None, False))
        for r in [Resposta(409, {"status": "INVALID"}), Resposta(409, {"error": {"code": "BALANCE_EXCEEDED"}})]:
            self.assertEqual(classificar(c, r, True, True, False)[:2], ("divergente", False))
        for r in [Resposta(), Resposta(202, {"status": "UNKNOWN"}), Resposta(429, {"error": {"code": "RATE_LIMITED"}})]:
            self.assertEqual(classificar(c, r, True, True, False)[:2], ("inconclusivo", None))

    def test_recibo_e_autor_precisam_corresponder(self):
        """Rejeita divergências no recibo e na autoria."""
        ev = fixture("Q3-A01").alvo
        autores = {ESTOQUE: {"mspId": "Org1MSP", "id": "autor-s2"}}
        registro = dict(ev.corpo["envelope"], author=autores[ESTOQUE], transactionId="tx123")
        resp = Resposta(201, {"status": "VALID", "operationId": ev.chave, "transactionId": "tx123",
                              "validationCode": 0, "resource": {"type": "event", "id": ev.id}})
        self.assertTrue(confere_registro(ev, registro, resp, autores))
        self.assertFalse(confere_registro(ev, dict(registro, author={"id": "autor-s1"}), resp, autores))
        self.assertFalse(confere_registro(ev, registro, Resposta(201, dict(resp.corpo, replayed=True)), autores))

    def test_runner_preserva_o_estado_da_observacao_antes_da_sonda(self):
        """Confere que a sonda não altera a observação anterior."""
        f = fixture("Q2-C06")
        estado = Estado(f, [f.sonda])
        antes = estado.esperado(f.preparo)
        depois_da_sonda = estado.esperado([*f.preparo, f.sonda])
        autores = {e.identidade: {"id": e.identidade} for e in [*f.preparo, f.alvo, f.sonda]}
        recusado = Resposta(403, {"error": {"code": "FORBIDDEN"}})
        registros = {}
        ordem = []

        def publicar(_api, _origens, ev, ao_enviar=None):
            """Simula o envio durante o teste da execução."""
            ordem.append(("publicar", ev.id))
            if ao_enviar:
                ao_enviar(True)
            if ev == f.alvo:
                return recusado, recusado
            registro = dict(ev.corpo["envelope"], author=autores[ev.identidade], transactionId=ev.chave)
            if ev == estado.ref:
                registro["nucleoPublico"] = ev.corpo["nucleo"]
            if ev == f.sonda:
                registro["nucleoPublico"] = {"origem": "ALMOX", "itens": estado.ref.corpo["nucleo"]["itens"]}
            registros[ev.id] = registro
            res = Resposta(201, {"status": "VALID", "operationId": ev.chave, "transactionId": ev.chave,
                                 "validationCode": 0, "resource": {"type": "event", "id": ev.id}})
            return res, res

        def ler_registro(_api, ev, conferir_ausencia=False):
            """Simula a leitura de um evento registrado."""
            ordem.append(("ler", ev.id))
            return registros.get(ev.id)

        with (
            patch("experimento.q2q3.executar.cadastrar_medicamento"),
            patch("experimento.q2q3.executar.publicar", side_effect=publicar),
            patch("experimento.q2q3.executar.aguardar_visibilidade"),
            patch("experimento.q2q3.executar.ler_registro", side_effect=ler_registro),
            patch.object(Estado, "observar", side_effect=[antes, antes, depois_da_sonda]),
        ):
            previsto = registro_planejado("teste", 1, 20261005, 1, f)
            linha = executar_ocorrencia(Mock(), Mock(), autores, f, previsto, False)
        self.assertTrue(linha["bloqueada"], linha["motivo"])
        self.assertEqual(linha["estado_antes"], linha["estado_depois"])
        self.assertEqual(linha["precondicoes"]["sonda_destino"]["estado"], depois_da_sonda)
        self.assertLess(ordem.index(("ler", f.alvo.id), ordem.index(("publicar", f.alvo.id))),
                        ordem.index(("publicar", f.sonda.id)))

    def test_aguarda_envio_aparecer_no_peer_da_ubs(self):
        """Confere a espera pela visibilidade da remessa na unidade."""
        ev = fixture("Q3-A01").alvo
        api = Mock()
        api.pedir.side_effect = [
            Resposta(404, {"error": {"code": "NOT_FOUND"}}),
            Resposta(200, {"transactionId": "tx"}),
        ]
        with patch("experimento.q2q3.executar.time.sleep") as esperar:
            aguardar_visibilidade(api, ev, Resposta(201, {"transactionId": "tx"}))
            esperar.assert_called_once()
        self.assertEqual([chamada.args for chamada in api.pedir.call_args_list],
                         [("ubs-a", "GET", f"/v1/events/{ev.id}")] * 2)

    def test_reconciliacao_consulta_sem_reenvio(self):
        """Verifica a conciliação por consulta sem novo envio."""
        api = Api("http://localhost:3000", {})
        pendente = Resposta(202, {"status": "UNKNOWN"})
        valido = Resposta(200, {"status": "VALID"})
        api.pedir = Mock(side_effect=[pendente, valido])
        with patch("experimento.q2q3.api.time.sleep"):
            self.assertEqual(api.conciliar(COMPRAS, "op", pendente), valido)
        self.assertEqual([chamada.args for chamada in api.pedir.call_args_list],
                         [(COMPRAS, "GET", "/v1/operations/op")] * 2)

    def test_m1_preserva_inconclusivas_enviadas_no_denominador(self):
        """Confere a inclusão de envios inconclusivos no denominador do indicador."""
        def linha(classe, enviou, estado, bloqueada=None, commit=None, falso=None):
            """Monta uma linha de resultado para o teste da métrica."""
            return {"classe": classe, "intervencao_confirmada": enviou, "estado_rodada": estado,
                    "bloqueada": bloqueada, "estado_commit": commit, "falso_positivo": falso}
        m = resumir([
            linha("invalida", True, "conforme", bloqueada=True), linha("invalida", True, "inconclusivo"),
            linha("invalida", False, "inconclusivo"), linha("controle", True, "conforme", commit="VALID"),
            linha("controle", True, "divergente", falso=True), linha("verificacao", True, "conforme", commit="VALID"),
        ])
        self.assertEqual(m["M1"], {"planejadas": 3, "enviadas": 2, "conclusivas": 1, "inconclusivas": 2,
                                   "conformes": 1, "bloqueadas": 1, "taxa_pct": 50.0})
        self.assertEqual(m["controles"]["taxa_pct"], 50.0)
        self.assertEqual(m["controles"]["falsos_bloqueios"], 1)
        self.assertEqual(resumir([])["M1"]["taxa_pct"], "NA")

    def test_esquema_cruza_csv_jsonl_e_plano(self):
        """Detecta inconsistências entre o plano, o CSV e as evidências JSONL."""
        f = fixture("Q2-C01")
        p = registro_planejado("teste", 1, 20261005, 1, f)
        e = dict.fromkeys(COLUNAS)
        e.update(p, estado_rodada="inconclusivo", intervencao_confirmada=False)
        with tempfile.TemporaryDirectory() as tmp:
            pasta = Path(tmp)
            with (pasta / "rodadas.csv").open("w", newline="") as c, (pasta / "evidencias.jsonl").open("w") as j:
                csv.DictWriter(c, fieldnames=COLUNAS).writeheader()
                gravar_rodada(c, j, e)
            self.assertEqual(validar(pasta, {"plano": [p]}), [e])
            with self.assertRaisesRegex(RuntimeError, "divergente do plano"):
                validar(pasta, {"plano": [dict(p, ordem=2)]})


if __name__ == "__main__":
    unittest.main()
