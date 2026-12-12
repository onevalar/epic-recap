// Shared by the page collector and extension modules. No data leaves the browser.
(() => {
  if (globalThis.__epicRecapPrivacy) return;
  const MASK = '******';
  const SENSITIVE = /authorization|cookie|token|secret|passw|pwd|api[-_]?key|session|credential|csrf|xsrf|phone|mobile|email|identity[-_]?card|card[-_]?number|cc[-_]?(?:number|csc)|\b(?:otp|cvv|cvc|pin)\b|one[-_]?time[-_]?code|验证码|校验码|银行卡|信用卡|身份证|手机号|电话号码|邮箱|密码|密钥/i;
  function maskText(value) {
    return String(value ?? '')
      .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9+/_=.\-]+/gi, `$1 ${MASK}`)
      .replace(/((?:authorization|cookie|token|secret|password|passwd|pwd|api[-_]?key|session|credential|csrf|xsrf|otp|cvv|cvc|card[-_]?number|one[-_]?time[-_]?code|验证码|校验码|银行卡|信用卡|手机号|电话号码|邮箱|密码|密钥)[\w-]*["']?\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s&,;<>"'\r\n]+)/gi, `$1${MASK}`)
      .replace(/\b[A-Z0-9._%+-]+(?:@|%40)[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, MASK)
      .replace(/(?<!\d)(?:\+?86[ -]?)?1[3-9]\d{9}(?!\d)/g, MASK)
      .replace(/(?<!\d)\d{17}[\dXx](?!\d)/g, MASK);
  }
  function redactValue(value, depth = 0, seen = new WeakSet()) {
    if (typeof value === 'string') return maskText(value);
    if (value === null || typeof value !== 'object') return value;
    if (depth > 12) return '[嵌套内容已省略]';
    if (seen.has(value)) return '[循环引用]';
    seen.add(value);
    const result = Array.isArray(value)
      ? value.map(v => redactValue(v, depth + 1, seen))
      : Object.fromEntries(Object.entries(value).map(([k, v]) => [k, SENSITIVE.test(k) ? MASK : redactValue(v, depth + 1, seen)]));
    seen.delete(value);
    return result;
  }
  function redactText(text) {
    if (!text) return text;
    text = String(text);
    if (/^\s*[\[{]/.test(text)) {
      try { return JSON.stringify(redactValue(JSON.parse(text))); } catch {}
    }
    if (/^[^\s=&]+=[^&]*(&[^\s=&]+=[^&]*)*$/.test(text)) {
      return text.split('&').map(p => {
        const i = p.indexOf('='), key = p.slice(0, i);
        try { if (SENSITIVE.test(decodeURIComponent(key))) return `${key}=${MASK}`; } catch {}
        return maskText(p);
      }).join('&');
    }
    return maskText(text);
  }
  function redactUrl(value, base) {
    try {
      const url = new URL(value, base);
      if (url.username) url.username = MASK;
      if (url.password) url.password = MASK;
      // Mask decoded values without losing repeated parameters or encoded slashes.
      const params = new URLSearchParams();
      for (const [key, val] of url.searchParams) {
        params.append(key, SENSITIVE.test(key) ? MASK : maskText(val));
      }
      url.search = params.toString();
      const maskComponent = part => {
        try {
          const value = decodeURIComponent(part);
          const masked = maskText(value);
          return masked === value ? part : encodeURIComponent(masked);
        } catch { return maskText(part); }
      };
      url.pathname = url.pathname.split('/').map(maskComponent).join('/');
      url.hash = url.hash.split(/([?&#])/).map(part => {
        const i = part.indexOf('=');
        if (i < 0) return maskComponent(part);
        const key = part.slice(0, i);
        try { if (SENSITIVE.test(decodeURIComponent(key))) return key + '=' + MASK; } catch {}
        return key + '=' + maskComponent(part.slice(i + 1));
      }).join('');
      return url.href;
    } catch { return maskText(value); }
  }
  Object.defineProperty(globalThis, '__epicRecapPrivacy', {
    value: Object.freeze({ MASK, SENSITIVE, maskText, redactText, redactValue, redactUrl }),
  });
})();
