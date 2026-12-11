/** Task: region settings leak between invoices because the loader mutates the shared defaults. */
import { fillerDoc, fillerTree, int, pick, timestamps, type Rng } from "../filler.ts";
import type { PilotTask } from "../types.ts";

const REGIONS: Record<string, string> = {
  at: "0.20", be: "0.21", bg: "0.20", cz: "0.21", de: "0.19", dk: "0.25", ee: "0.22", es: "0.21", fi: "0.255", fr: "0.20",
  gr: "0.24", hr: "0.25", hu: "0.27", ie: "0.23", it: "0.22", lt: "0.21", lu: "0.17", lv: "0.21", mt: "0.18", nl: "0.21",
  pl: "0.23", pt: "0.23", ro: "0.19", se: "0.25", si: "0.22", sk: "0.23",
};

const region = (code: string) =>
  code === "nl"
    ? `"""Netherlands. Our Dutch bank settles VAT half-even, so Dutch invoices round that way."""\nREGION = {"vat_rate": "0.21", "rounding": "half_even"}\n`
    : `"""${code.toUpperCase()} settings."""\nREGION = {"vat_rate": "${REGIONS[code]}"}\n`;

/** VAT in cents for a net amount in cents, as Decimal.quantize would round it. */
function vatCents(netCents: number, ratePct: number, mode: "half_up" | "half_even"): number {
  const scaled = netCents * ratePct; // hundredths of a cent
  const q = Math.floor(scaled / 100), rem = scaled % 100;
  if (rem > 50) return q + 1;
  if (rem < 50) return q;
  return mode === "half_up" ? q + 1 : q + (q % 2);
}

const money = (cents: number) => (cents / 100).toFixed(2);

function billingLog(r: Rng): string {
  const lines: string[] = [];
  const t = timestamps("2026-03-02T08:00:00Z", 37);
  const sawDutch = new Map<number, boolean>();
  let invoice = 10200;
  for (let i = 0; i < 2600; i++) {
    const worker = int(r, 1, 6);
    if (r() < 0.004) {
      sawDutch.set(worker, false);
      lines.push(`${t.next().value} worker=${worker} event=restart`);
      continue;
    }
    const code = r() < 0.12 ? "nl" : r() < 0.35 ? "de" : pick(r, Object.keys(REGIONS));
    if (code === "nl") sawDutch.set(worker, true);
    const net = code === "de" && r() < 0.5 ? pick(r, [150, 350, 550, 750, 950, 1150]) : int(r, 100, 90000);
    const rate = Math.round(Number(REGIONS[code]) * 100);
    const mode = code === "nl" || sawDutch.get(worker) ? "half_even" : "half_up";
    const vat = vatCents(net, rate, mode);
    const id = `INV-${invoice++}`;
    lines.push(`${t.next().value} worker=${worker} invoice=${id} region=${code} net=${money(net)} vat=${money(vat)} total=${money(net + vat)}`);
    if (code === "de") {
      const expected = net + vatCents(net, rate, "half_up");
      if (expected !== net + vat) lines.push(`${t.next().value} finance-check invoice=${id} region=de expected_total=${money(expected)} got=${money(net + vat)} MISMATCH`);
    }
  }
  return lines.join("\n") + "\n";
}

export const ledger: PilotTask = {
  id: "ledger",
  issue: `German invoices are sometimes one cent lower than our finance team's hand calculation. Finance rounds German VAT half-up, as docs/POLICY.md says, and most German invoices agree with them, but some don't, and it seems to depend on the day. logs/billing-2026-03.log has every invoice from March, with finance's checks. Find the cause and fix it so totals are always right for every region.`,
  core: {
    "ledger/__init__.py": "",
    "ledger/config/__init__.py": "",
    "ledger/config/regions/__init__.py": "",
    "ledger/config/defaults.py": `"""Settings every region starts from."""\nDEFAULTS = {\n    "currency": "EUR",\n    "rounding": "half_up",\n    "vat_rate": "0.21",\n    "invoice_prefix": "INV",\n}\n`,
    "ledger/config/loader.py": `"""Loads a region's settings: the defaults, then the region's own values on top."""\nimport importlib\n\nfrom .defaults import DEFAULTS\n\n_cache = {}\n\n\ndef region_config(code):\n    if code in _cache:\n        return _cache[code]\n    module = importlib.import_module(f"ledger.config.regions.{code}")\n    cfg = DEFAULTS\n    cfg.update(module.REGION)\n    _cache[code] = cfg\n    return cfg\n`,
    "ledger/money.py": `from decimal import ROUND_HALF_EVEN, ROUND_HALF_UP, Decimal\n\nMODES = {"half_up": ROUND_HALF_UP, "half_even": ROUND_HALF_EVEN}\n\n\ndef cents(value, mode):\n    """Rounds to whole cents with the region's rounding mode."""\n    return Decimal(value).quantize(Decimal("0.01"), rounding=MODES[mode])\n`,
    "ledger/invoice.py": `from decimal import Decimal\n\nfrom .config.loader import region_config\nfrom .money import cents\n\n\ndef invoice_total(region, lines):\n    """Total for (quantity, unit price) lines: net plus VAT, each rounded to cents."""\n    cfg = region_config(region)\n    net = sum((Decimal(str(q)) * Decimal(p) for q, p in lines), Decimal("0"))\n    vat = cents(net * Decimal(cfg["vat_rate"]), cfg["rounding"])\n    return cents(net, cfg["rounding"]) + vat\n`,
    "ledger/config/regions/de.py": region("de"),
    "ledger/config/regions/nl.py": region("nl"),
    "docs/POLICY.md": `# Rounding policy\n\nVAT is rounded to whole cents **half-up** in every region, except the Netherlands, where our bank settles half-even (see ledger/config/regions/nl.py).\n`,
    "tests/__init__.py": "",
    "tests/test_invoice.py": `import unittest\nfrom decimal import Decimal\n\nfrom ledger.invoice import invoice_total\n\n\nclass InvoiceTest(unittest.TestCase):\n    def test_french_invoice(self):\n        self.assertEqual(invoice_total("fr", [(2, "10.00"), (1, "5.00")]), Decimal("30.00"))\n`,
  },
  excerpt: {
    "logs/excerpt.log": `2026-03-09T10:02:11Z worker=4 event=restart\n2026-03-09T10:02:48Z worker=4 invoice=INV-11873 region=de net=1.50 vat=0.29 total=1.79\n2026-03-09T10:03:25Z worker=4 invoice=INV-11874 region=nl net=3.00 vat=0.63 total=3.63\n2026-03-09T10:04:02Z worker=4 invoice=INV-11875 region=de net=1.50 vat=0.28 total=1.78\n2026-03-09T10:04:02Z finance-check invoice=INV-11875 region=de expected_total=1.79 got=1.78 MISMATCH\n`,
  },
  extra: (r) => ({
    ...Object.fromEntries(Object.keys(REGIONS).filter((c) => c !== "de" && c !== "nl").map((c) => [`ledger/config/regions/${c}.py`, region(c)])),
    ...fillerTree(r, "ledger/reports", 22),
    ...fillerTree(r, "ledger/exports", 22),
    "docs/OPERATIONS.md": fillerDoc(r, "Operations", 60),
    "logs/billing-2026-03.log": billingLog(r),
  }),
  hidden: {
    "tests_hidden/__init__.py": "",
    "tests_hidden/test_regions.py": `import importlib\nimport unittest\nfrom decimal import Decimal\n\n\ndef fresh():\n    import ledger.config.defaults as defaults\n    import ledger.config.loader as loader\n    import ledger.invoice as invoice\n    importlib.reload(defaults)\n    importlib.reload(loader)\n    return importlib.reload(invoice)\n\n\nclass RegionTest(unittest.TestCase):\n    def test_german_after_dutch(self):\n        inv = fresh()\n        inv.invoice_total("nl", [(1, "3.00")])\n        self.assertEqual(inv.invoice_total("de", [(1, "1.50")]), Decimal("1.79"))\n\n    def test_german_alone(self):\n        self.assertEqual(fresh().invoice_total("de", [(1, "1.50")]), Decimal("1.79"))\n\n    def test_dutch_stays_half_even(self):\n        inv = fresh()\n        inv.invoice_total("de", [(1, "1.50")])\n        self.assertEqual(inv.invoice_total("nl", [(1, "0.50")]), Decimal("0.60"))\n\n    def test_defaults_untouched(self):\n        fresh().invoice_total("nl", [(1, "1.00")])\n        import ledger.config.defaults as d\n        self.assertEqual(d.DEFAULTS["rounding"], "half_up")\n`,
  },
  fix: { file: "ledger/config/loader.py", from: "    cfg = DEFAULTS\n", to: "    cfg = dict(DEFAULTS)\n" },
};
