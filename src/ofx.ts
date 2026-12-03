import fs from "node:fs";

export interface ParsedOfxAccount {
  acctId: string;
  ledgerBalanceCents: number | null;
}

export interface ParsedOfxTransaction {
  fitid: string;
  amountCents: number;
  postedAt: string;
  payee: string | null;
  memo: string | null;
}

export interface ParsedOfxStatement {
  account: ParsedOfxAccount;
  transactions: ParsedOfxTransaction[];
}

/** Parse an OFX or QFX file (SGML v1 or XML v2) expecting a single statement. */
export function parseOfxFile(filePath: string): ParsedOfxStatement {
  const raw = fs.readFileSync(filePath, "utf8");
  return parseOfxContent(raw);
}

/** Parse all account statement blocks from an OFX or QFX file. */
export function parseOfxFileStatements(filePath: string): ParsedOfxStatement[] {
  const raw = fs.readFileSync(filePath, "utf8");
  return parseOfxStatements(raw);
}

/** Parse OFX/QFX content expecting a single account statement. */
export function parseOfxContent(raw: string): ParsedOfxStatement {
  const statements = parseOfxStatements(raw);
  if (statements.length > 1) {
    const ids = statements.map((s) => s.account.acctId).join(", ");
    throw new Error(
      `OFX parse error: multiple statements (${ids}); use parseOfxStatements`,
    );
  }
  return statements[0];
}

/** Parse all account statements (`<STMTRS>` / `<CCSTMTRS>`) from OFX/QFX content. */
export function parseOfxStatements(raw: string): ParsedOfxStatement[] {
  const xmlLike = isXmlOfx(raw);
  const statementBlocks = extractStatementBlocks(raw, xmlLike);
  if (statementBlocks.length > 0) {
    return statementBlocks.map((block) => parseStatementBlock(block, xmlLike));
  }
  return [parseStatementBlock(raw, xmlLike)];
}

function parseStatementBlock(block: string, xmlLike: boolean): ParsedOfxStatement {
  const acctId = extractAccountId(block, xmlLike);

  let ledgerBalanceCents: number | null = null;
  const balAmt = extractNestedAmount(block, "LEDGERBAL", "BALAMT", xmlLike);
  if (balAmt !== null) {
    ledgerBalanceCents = ofxAmountToCents(balAmt);
  }

  const transactions: ParsedOfxTransaction[] = [];
  const blocks = extractStmtTrnBlocks(block, xmlLike);
  for (const txBlock of blocks) {
    const fitid = extractTag(txBlock, "FITID", xmlLike);
    const trnAmt = extractTag(txBlock, "TRNAMT", xmlLike);
    const dtPosted = extractTag(txBlock, "DTPOSTED", xmlLike);
    if (!fitid || trnAmt === null || !dtPosted) {
      throw new Error(
        "OFX parse error: STMTTRN missing required FITID, TRNAMT, or DTPOSTED",
      );
    }
    const name = extractTag(txBlock, "NAME", xmlLike);
    const memo = extractTag(txBlock, "MEMO", xmlLike);
    transactions.push({
      fitid,
      amountCents: ofxAmountToCents(trnAmt),
      postedAt: ofxDateToIso(dtPosted),
      payee: name,
      memo: memo ?? name,
    });
  }

  return {
    account: { acctId, ledgerBalanceCents },
    transactions,
  };
}

function extractStatementBlocks(raw: string, xml: boolean): string[] {
  if (xml) {
    const blocks = collectMatches(
      raw,
      /<((?:CC)?STMTRS)\b[^>]*>[\s\S]*?<\/\1>/gi,
    );
    const openTags = collectMatches(raw, /<(?:CC)?STMTRS\b[^>]*>/gi);
    if (openTags.length !== blocks.length) {
      throw new Error("OFX parse error: unclosed STMTRS/CCSTMTRS block");
    }
    return blocks;
  }
  return collectMatches(
    raw,
    /<(?:CC)?STMTRS\b[^>]*>[\s\S]*?(?:<\/(?:CC)?STMTRS>|(?=<(?:CC)?STMTRS\b|<\/?(?:CC)?STMTTRNRS>|<\/?(?:BANK|CREDITCARD)MSGSRSV1>|<\/OFX>|$))/gi,
  );
}

function extractAccountId(block: string, xml: boolean): string {
  const fromRe = xml
    ? /<(?:BANK|CC)ACCTFROM\b[^>]*>[\s\S]*?<\/(?:BANK|CC)ACCTFROM>/gi
    : /<(?:BANK|CC)ACCTFROM\b[^>]*>[\s\S]*?(?=<\/(?:BANK|CC)ACCTFROM>|<BANKTRANLIST|<LEDGERBAL|<AVAILBAL|<\/(?:CC)?STMTRS>|$)/gi;
  const fromBlocks = collectMatches(block, fromRe);
  const acctIds =
    fromBlocks.length > 0
      ? uniqueNonEmpty(fromBlocks.flatMap((b) => extractAllTags(b, "ACCTID", xml)))
      : uniqueNonEmpty(extractAllTags(stripAcctToBlocks(block, xml), "ACCTID", xml));

  if (acctIds.length === 0) {
    throw new Error("OFX parse error: missing ACCTID");
  }
  if (acctIds.length > 1) {
    throw new Error(
      `OFX parse error: multiple ACCTID values (${acctIds.join(", ")}); split into one account per file`,
    );
  }
  return acctIds[0];
}

function stripAcctToBlocks(content: string, xml: boolean): string {
  const toRe = xml
    ? /<(?:BANK|CC)ACCTTO\b[^>]*>[\s\S]*?<\/(?:BANK|CC)ACCTTO>/gi
    : /<(?:BANK|CC)ACCTTO\b[^>]*>[\s\S]*?(?=<\/(?:BANK|CC)ACCTTO>|<\/STMTTRN>|<STMTTRN>|<\/BANKTRANLIST>|<LEDGERBAL|<\/(?:CC)?STMTRS>|$)/gi;
  return content.replace(toRe, "");
}

function collectMatches(content: string, re: RegExp): string[] {
  const matches: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(content)) !== null) {
    matches.push(m[0]);
  }
  return matches;
}

function isXmlOfx(raw: string): boolean {
  const trimmed = raw.trimStart();
  if (trimmed.startsWith("<?xml") || trimmed.startsWith("<OFX")) {
    return true;
  }
  return /<OFX>\s*<\/?OFX>/i.test(raw) || /<OFX xmlns/i.test(raw);
}

function extractTag(content: string, tag: string, xml: boolean): string | null {
  const all = extractAllTags(content, tag, xml);
  return all[0] ?? null;
}

function extractAllTags(content: string, tag: string, xml: boolean): string[] {
  const values: string[] = [];
  if (xml) {
    const re = new RegExp(`<${tag}>([^<]*)</${tag}>`, "gi");
    let m: RegExpExecArray | null;
    while ((m = re.exec(content)) !== null) {
      values.push(decodeXmlEntities(m[1].trim()));
    }
    return values;
  }
  const re = new RegExp(`<${tag}>([^\\r\\n<]+)`, "gi");
  let m: RegExpExecArray | null;
  while ((m = re.exec(content)) !== null) {
    values.push(m[1].trim());
  }
  return values;
}

function uniqueNonEmpty(values: string[]): string[] {
  return [...new Set(values.filter((v) => v.length > 0))];
}

function extractNestedAmount(
  content: string,
  outer: string,
  inner: string,
  xml: boolean,
): string | null {
  const outerRe = xml
    ? new RegExp(`<${outer}>[\\s\\S]*?</${outer}>`, "i")
    : new RegExp(`<${outer}>[\\s\\S]*?(?=<${outer}>|<${outer}/|$)`, "i");
  const block = content.match(outerRe)?.[0];
  if (!block) {
    return null;
  }
  return extractTag(block, inner, xml);
}

function extractStmtTrnBlocks(content: string, xml: boolean): string[] {
  if (xml) {
    const re = /<STMTTRN>([\s\S]*?)<\/STMTTRN>/gi;
    const blocks: string[] = [];
    let m: RegExpExecArray | null;
    while ((m = re.exec(content)) !== null) {
      blocks.push(m[0]);
    }
    return blocks;
  }
  const re = /<STMTTRN>([\s\S]*?)(?=<STMTTRN>|<\/?BANKTRANLIST|<\/BANKTRANLIST|<\/(?:CC)?STMTRS|<LEDGERBAL|<AVAILBAL|$)/gi;
  const blocks: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(content)) !== null) {
    blocks.push(m[0]);
  }
  if (blocks.length === 0) {
    const fallback = /<STMTTRN>[\s\S]*/gi;
    const fm = content.match(fallback);
    if (fm) {
      blocks.push(...fm);
    }
  }
  return blocks;
}

/** Parse OFX monetary amounts into signed integer cents without floating point. */
export function ofxAmountToCents(amount: string): number {
  let s = amount.trim();
  if (!s) {
    throw new Error(`Invalid TRNAMT/BALAMT: ${amount}`);
  }

  let negative = false;
  if (s.startsWith("-")) {
    negative = true;
    s = s.slice(1).trim();
  } else if (s.startsWith("+")) {
    s = s.slice(1).trim();
  }

  const lastComma = s.lastIndexOf(",");
  const lastDot = s.lastIndexOf(".");
  let normalized: string;

  if (lastComma !== -1 && lastDot !== -1) {
    if (lastComma > lastDot) {
      normalized = s.replace(/\./g, "").replace(",", ".");
    } else {
      normalized = s.replace(/,/g, "");
    }
  } else if (lastComma !== -1) {
    const fracLen = s.length - lastComma - 1;
    normalized = fracLen === 2 ? s.replace(",", ".") : s.replace(/,/g, "");
  } else if (lastDot !== -1) {
    const fracLen = s.length - lastDot - 1;
    if (fracLen === 2 || fracLen === 1) {
      normalized = s;
    } else if (/^\d{1,3}(\.\d{3})+$/.test(s)) {
      normalized = s.replace(/\./g, "");
    } else {
      normalized = s;
    }
  } else {
    normalized = s;
  }

  return decimalStringToCents(normalized, negative, amount);
}

function decimalStringToCents(normalized: string, negative: boolean, raw: string): number {
  const match = /^(\d+)(?:\.(\d+))?$/.exec(normalized);
  if (!match) {
    throw new Error(`Invalid TRNAMT/BALAMT: ${raw}`);
  }

  const wholePart = match[1];
  let fracPart = match[2] ?? "";
  if (fracPart.length > 2) {
    const roundUp = fracPart[2] >= "5";
    fracPart = fracPart.slice(0, 2);
    let whole = BigInt(wholePart);
    let frac = BigInt((fracPart + "00").slice(0, 2));
    if (roundUp) {
      frac += 1n;
      if (frac >= 100n) {
        whole += 1n;
        frac -= 100n;
      }
    }
    const cents = whole * 100n + frac;
    const signed = negative ? -cents : cents;
    if (signed < BigInt(Number.MIN_SAFE_INTEGER) || signed > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new Error(`Invalid TRNAMT/BALAMT: ${raw}`);
    }
    return Number(signed);
  }

  const fracPadded = (fracPart + "00").slice(0, 2);
  const cents = BigInt(wholePart) * 100n + BigInt(fracPadded);
  const signed = negative ? -cents : cents;
  return Number(signed);
}

function ofxDateToIso(dtPosted: string): string {
  const digits = dtPosted.replace(/\D/g, "");
  if (digits.length < 8) {
    throw new Error(`Invalid DTPOSTED: ${dtPosted}`);
  }
  const year = digits.slice(0, 4);
  const month = digits.slice(4, 6);
  const day = digits.slice(6, 8);
  const hour = digits.length >= 10 ? digits.slice(8, 10) : "00";
  const minute = digits.length >= 12 ? digits.slice(10, 12) : "00";
  const second = digits.length >= 14 ? digits.slice(12, 14) : "00";
  return `${year}-${month}-${day}T${hour}:${minute}:${second}Z`;
}

function decodeXmlEntities(value: string): string {
  return value
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}
