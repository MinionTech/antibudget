import fs from "node:fs";

export interface ParsedOfxAccount {
  acctId: string;
  ledgerBalanceCents: number | null;
  ledgerBalanceAsOf: string | null;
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
  const bytes = fs.readFileSync(filePath);
  return parseOfxContent(decodeOfxBuffer(bytes));
}

/** Parse all account statement blocks from an OFX or QFX file. */
export function parseOfxFileStatements(filePath: string): ParsedOfxStatement[] {
  const bytes = fs.readFileSync(filePath);
  return parseOfxStatements(decodeOfxBuffer(bytes));
}

type SupportedOfxEncoding = "utf-8" | "windows-1252" | "utf-16le" | "utf-16be";

const UTF8_ENCODINGS = new Set(["UTF-8", "UTF8", "65001"]);
const WIN1252_ENCODINGS = new Set([
  "1252",
  "CP1252",
  "WINDOWS-1252",
  "ISO-8859-1",
  "8859-1",
  "LATIN1",
]);

/** Decode raw OFX/QFX file bytes using BOM, XML encoding, or OFX v1 header charset. */
export function decodeOfxBuffer(bytes: Uint8Array): string {
  const encoding = detectOfxEncoding(bytes);
  return new TextDecoder(encoding).decode(bytes);
}

function detectOfxEncoding(bytes: Uint8Array): SupportedOfxEncoding {
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return "utf-8";
  }
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return "utf-16le";
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return "utf-16be";
  }

  const rawHeader = new TextDecoder("latin1").decode(
    bytes.subarray(0, Math.min(bytes.byteLength, 4096)),
  );
  const ofxStart = rawHeader.search(/<OFX[\s>]/i);
  const header = ofxStart === -1 ? rawHeader : rawHeader.slice(0, ofxStart);

  const xmlEncoding = /<\?xml\b[^>]*\bencoding=["']([^"']+)["']/i.exec(header)?.[1]
    ?.trim()
    .toUpperCase();
  if (xmlEncoding === "UTF-8" || xmlEncoding === "UTF8") {
    return "utf-8";
  }
  if (xmlEncoding && WIN1252_ENCODINGS.has(xmlEncoding)) {
    return "windows-1252";
  }

  let encodingHeader: string | undefined;
  let charsetHeader: string | undefined;
  for (const line of header.split(/\r?\n/)) {
    const match = /^\s*([A-Za-z0-9_-]+)\s*:\s*([^\r\n]+?)\s*$/.exec(line);
    if (!match) {
      continue;
    }
    const key = match[1].toUpperCase();
    const value = match[2].toUpperCase();
    if (key === "ENCODING") {
      encodingHeader = value;
    } else if (key === "CHARSET") {
      charsetHeader = value;
    }
  }

  if (
    encodingHeader === "UTF-8" ||
    encodingHeader === "UTF8" ||
    (charsetHeader !== undefined && UTF8_ENCODINGS.has(charsetHeader))
  ) {
    return "utf-8";
  }
  if (
    (encodingHeader !== undefined && WIN1252_ENCODINGS.has(encodingHeader)) ||
    (charsetHeader !== undefined && WIN1252_ENCODINGS.has(charsetHeader))
  ) {
    return "windows-1252";
  }

  return "utf-8";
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
  const balAmt = extractNestedTag(block, "LEDGERBAL", "BALAMT", xmlLike);
  if (balAmt !== null) {
    ledgerBalanceCents = ofxAmountToCents(balAmt);
  }
  let ledgerBalanceAsOf: string | null = null;
  const dtAsOf = extractNestedTag(block, "LEDGERBAL", "DTASOF", xmlLike);
  if (dtAsOf) {
    ledgerBalanceAsOf = ofxDateToIsoMillis(dtAsOf);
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
    account: { acctId, ledgerBalanceCents, ledgerBalanceAsOf },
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

function extractNestedTag(
  content: string,
  outer: string,
  inner: string,
  xml: boolean,
): string | null {
  const outerRe = xml
    ? new RegExp(`<${outer}\\b[^>]*>[\\s\\S]*?</${outer}>`, "i")
    : new RegExp(
        `<${outer}\\b[^>]*>[\\s\\S]*?(?=</${outer}>|</?(?:AVAILBAL|LEDGERBAL|BANKTRANLIST|(?:CC)?STMTRS|OFX)\\b|<${outer}\\b|$)`,
        "i",
      );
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

function parseOfxDateUtcMs(dtPosted: string): number {
  const trimmed = dtPosted.trim();
  const match =
    /^(\d{4})(\d{2})(\d{2})(?:(\d{2})(?:(\d{2})(?:(\d{2})(?:\.(\d+))?)?)?)?(?:\[([^\]]+)\])?$/.exec(
      trimmed,
    );
  if (!match) {
    throw new Error(`Invalid DTPOSTED: ${dtPosted}`);
  }

  const year = Number.parseInt(match[1], 10);
  const month = Number.parseInt(match[2], 10);
  const day = Number.parseInt(match[3], 10);
  const hour = match[4] ? Number.parseInt(match[4], 10) : 0;
  const minute = match[5] ? Number.parseInt(match[5], 10) : 0;
  const second = match[6] ? Number.parseInt(match[6], 10) : 0;
  const millis = match[7] ? Number.parseInt((match[7] + "000").slice(0, 3), 10) : 0;

  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    throw new Error(`Invalid DTPOSTED: ${dtPosted}`);
  }

  const baseDate = new Date(Date.UTC(year, month - 1, day, hour, minute, second, millis));
  if (
    baseDate.getUTCFullYear() !== year ||
    baseDate.getUTCMonth() !== month - 1 ||
    baseDate.getUTCDate() !== day
  ) {
    throw new Error(`Invalid DTPOSTED: ${dtPosted}`);
  }

  const offsetMinutes = match[8] !== undefined ? parseOfxTimezoneOffsetMinutes(match[8], dtPosted) : 0;
  return baseDate.getTime() - offsetMinutes * 60_000;
}

/** Parse an OFX DTPOSTED timestamp (with optional fractional seconds and `[offset:TZ]` suffix) into ISO-8601 UTC. */
export function ofxDateToIso(dtPosted: string): string {
  return new Date(parseOfxDateUtcMs(dtPosted)).toISOString().replace(/\.\d{3}Z$/, "Z");
}

/** Parse an OFX timestamp into canonical fixed-width millisecond ISO-8601 UTC (`...SSSZ`). */
export function ofxDateToIsoMillis(dtValue: string): string {
  return new Date(parseOfxDateUtcMs(dtValue)).toISOString();
}

function parseOfxTimezoneOffsetMinutes(tzSpec: string, rawDtPosted: string): number {
  const trimmed = tzSpec.trim();
  const hmMatch = /^([+-]?\d{1,2}):(\d{2})(?::[^\]]+)?$/.exec(trimmed);
  if (hmMatch) {
    const sign = hmMatch[1].startsWith("-") ? -1 : 1;
    const absHours = Number.parseInt(hmMatch[1].replace(/^[+-]/, ""), 10);
    const minutes = Number.parseInt(hmMatch[2], 10);
    if (minutes >= 60) {
      throw new Error(`Invalid DTPOSTED: ${rawDtPosted}`);
    }
    const offsetMinutes = sign * (absHours * 60 + minutes);
    if (!Number.isFinite(offsetMinutes) || Math.abs(offsetMinutes) > 14 * 60) {
      throw new Error(`Invalid DTPOSTED: ${rawDtPosted}`);
    }
    return offsetMinutes;
  }

  const decMatch = /^([+-]?\d{1,2}(?:\.\d+)?)(?::[^\]]+)?$/.exec(trimmed);
  if (decMatch) {
    const offsetMinutes = Math.round(Number(decMatch[1]) * 60);
    if (!Number.isFinite(offsetMinutes) || Math.abs(offsetMinutes) > 14 * 60) {
      throw new Error(`Invalid DTPOSTED: ${rawDtPosted}`);
    }
    return offsetMinutes;
  }

  throw new Error(`Invalid DTPOSTED: ${rawDtPosted}`);
}

function decodeXmlEntities(value: string): string {
  return value
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}
