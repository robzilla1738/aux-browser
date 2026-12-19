
export const REDACTED = '[redacted:capture]';

const SECRET_AUTOCOMPLETE = new Set(['current-password', 'new-password', 'one-time-code', 'cc-number', 'cc-csc', 'cc-exp', 'cc-exp-month', 'cc-exp-year', 'cc-name']);
/** Secret field labels, as a whole word or a compound (`field-label:<word>`). */
const SECRET_LABELS: readonly [string, RegExp][] = [
  ['cvv', /cvv/i], ['cvc', /cvc/i], ['csc', /\bcsc\b/i], ['otp', /\botp\b|otp(?=[a-z]*code)/i], ['pin', /\bpin\b|pin(?=code|number)/i], ['passcode', /passcode/i],
  ['password', /password|passwd/i], ['passphrase', /passphrase/i], ['ssn', /\bssn\b/i], ['social security', /social\s*security/i], ['secret', /(?<![a-z])secret(?![a-z])|secret(?=[\s_-]?(?:key|code|answer|question|phrase|token))/i],
  ['card number', /card\s*(?:number|no\b)|cardnumber/i],
  ['code', /(?:verification|security|auth(?:entication)?|one[\s-]?time|2fa|mfa|sms|login|confirmation|recovery|backup)[\s_-]*code/i],
];

/** The rule that keeps a field's value out of a capture, or null (2.7, the first three rules, first match wins). Labels are
 * whole words, so "Secretary" or "Pinned" is an ordinary field. */
export function fieldRule({inputType, autocomplete, label}: {inputType?: string | null; autocomplete?: string | null; label?: string | null}): string | null {
  const type = (inputType ?? '').toLowerCase();
  // A phone field is not a secret by its type: a one-time code typed into one is caught by its autocomplete or label.
  if (type === 'password') return `input-type:${type}`;
  const token = (autocomplete ?? '').toLowerCase().split(/\s+/).find(part => SECRET_AUTOCOMPLETE.has(part));
  if (token) return `autocomplete:${token}`;
  const found = SECRET_LABELS.find(([, pattern]) => pattern.test(label ?? ''));
  return found ? `field-label:${found[0]}` : null;
}

const NETWORKS: readonly [RegExp, readonly number[]][] = [
  [/^4/, [13, 16, 19]],                                                  // Visa
  [/^(5[1-5]|2(2[2-9][1-9]|2[3-9]\d|[3-6]\d\d|7[01]\d|720))/, [16]],     // Mastercard
  [/^3[47]/, [15]],                                                      // American Express
  [/^(6011|65|64[4-9])/, [16, 19]],                                      // Discover
  [/^35(2[89]|[3-8]\d)/, [16, 19]],                                      // JCB
  [/^(30[0-5]|36|38|39)/, [14, 16, 19]],                                 // Diners Club
  [/^62/, [16, 17, 18, 19]],                                             // UnionPay
];
function luhn(digits: string): boolean {
  let sum = 0;
  for (let index = 0; index < digits.length; index++) {
    let value = Number(digits[digits.length - 1 - index]);
    if (index % 2 === 1) value = value * 2 > 9 ? value * 2 - 9 : value * 2;
    sum += value;
  }
  return digits.length >= 13 && digits.length <= 19 && sum % 10 === 0 && NETWORKS.some(([prefix, lengths]) => prefix.test(digits) && lengths.includes(digits.length));
}

// A bare "code" counts only after a word that makes it a sign-in code: "building code 2026" and "project code 48151" are kept.
const OTP_WORD = '(?:one[\\s-]?time\\s+(?:pass)?code|passcode|otp|(?<=\\b(?:verification|security|login|sign[\\s-]?in|confirmation|auth|authentication|access|2fa|mfa|sms|your)\\s+)code)';
const NOT_OTP = /(?:zip|postal|error|status|area)\s*$/i;
/** The value shapes, in order (2.7). Each match is replaced; the rest of the value is kept. */
const SHAPES: readonly {rule: string; pattern: RegExp; keep?(match: RegExpExecArray, text: string): boolean}[] = [
  {rule: 'private-key-block', pattern: /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z0-9]+ )*PRIVATE KEY-----|$)/g},
  {rule: 'jwt', pattern: /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g},
  {rule: 'aws-access-key', pattern: /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g},
  {rule: 'api-key', pattern: /\b(?:github_pat|sk|pk|rk|ghp|gho)[_-][A-Za-z0-9_-]{16,}/g},
  {rule: 'slack-token', pattern: /\bxox[pborsa]-[A-Za-z0-9-]{10,}/g},
  {rule: 'labeled-secret', pattern: /\b(?:cvv|cvc|pin)\s*[:=]\s*\d{3,6}\b|\b(?:secret\s+key|api\s+key|password|passphrase|token)\s*[:=]\s*\S{8,}/gi},
  {rule: 'otp-numeric', pattern: new RegExp(`\\b${OTP_WORD}\\b[\\s:#-]*(\\d(?:[\\s-]?\\d){3,7})\\b`, 'gi'), keep: (match, text) => NOT_OTP.test(text.slice(0, match.index))},
  {rule: 'otp-numeric-reverse', pattern: new RegExp(`\\b(\\d(?:[\\s-]?\\d){3,7})\\b[\\s:-]*(?:is\\s+)?(?:your\\s+)?${OTP_WORD}\\b`, 'gi')},
  {rule: 'payment-card', pattern: /\b\d(?:[ -]?\d){12,18}\b/g, keep: match => !luhn(match[0].replace(/[ -]/g, ''))},
];

/** Each value shape in `text` replaced by `[redacted:capture]`; `rule` names what matched, joined by `+`, or null. */
export function redactValueShapes(text: string): {text: string; rule: string | null} {
  const rules: string[] = [];
  let out = text;
  for (const {rule, pattern, keep} of SHAPES) {
    pattern.lastIndex = 0;
    out = out.replace(pattern, (...args) => {
      const match = Object.assign([args[0]] as unknown as RegExpExecArray, {index: args.at(-2) as number});
      if (keep?.(match, args.at(-1) as string)) return args[0];
      if (!rules.includes(rule)) rules.push(rule);
      return REDACTED;
    });
  }
  return {text: out, rule: rules.length ? rules.join('+') : null};
}
