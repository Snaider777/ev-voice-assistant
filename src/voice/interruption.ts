/**
 * Interruption §35 — EV must stop speaking immediately.
 * Commands: "EV, para" / "EV, silencio" / "EV, cancela" / "EV, detente" (+ en variants)
 */

const INTERRUPT_PATTERNS: RegExp[] = [
  /\bpara\b/i,
  /\bsilencio\b/i,
  /\bcancela\b/i,
  /\bdetente\b/i,
  /\bc[aá]llate\b/i,
  /\balto\b/i,
  /\bbasta\b/i,
  /\bstop speaking\b/i,
  /\bcancel task\b/i,
  /\bcancel\b/i,
  /\bstop\b/i,
  /\bgracias\b/i,
  /\beso es todo\b/i,
  /\bya entend[ií]\b/i,
  /\bya gracias\b/i,
  /\bgracias ivi\b/i,
];

export function isInterruptionCommand(text: string): boolean {
  const normalized = text.trim().toLowerCase();
  // Must contain EV or be short command? For FASE 2, any interruption keyword counts.
  // But to avoid false trigger on "para qué", require either "ev" prefix or standalone.
  const hasEv = /\bev\b/i.test(text);
  if (hasEv) {
    return INTERRUPT_PATTERNS.some((re) => re.test(text));
  }
  // Without EV, only strong keywords (incluye gracias/eso es todo)
  const strong = /^(para|silencio|cancela|detente|c[aá]llate|alto|basta|stop|cancel|gracias|eso es todo|ya entend)/i;
  if (strong.test(normalized)) {
    return INTERRUPT_PATTERNS.some((re) => re.test(text));
  }
  // Natural interruption: "gracias por la informacion" etc.
  if (/gracias.*(informaci|todo|ivi)|eso es todo|ya entend/i.test(normalized)) return true;
  return false;
}
