import { createHmac, timingSafeEqual } from 'node:crypto';

export function createTelegramAuth(token) {
  const key = createHmac('sha256', 'WebAppData').update(token).digest();
  return (authorization) => {
    if (!authorization?.startsWith('tma ')) return;
    const params = new URLSearchParams(authorization.slice(4));
    const hash = params.get('hash');
    if (!hash || !/^[a-f0-9]{64}$/i.test(hash)) return;
    if (new Set(params.keys()).size !== params.size) return;
    params.delete('hash');
    params.sort();

    const data = Array.from(params, ([name, value]) => `${name}=${value}`).join('\n');
    const expected = createHmac('sha256', key).update(data).digest();
    if (!timingSafeEqual(expected, Buffer.from(hash, 'hex'))) return;

    const age = Math.floor(Date.now() / 1000) - Number(params.get('auth_date'));
    if (!Number.isInteger(age) || age < -30 || age > 86400) return;
    try {
      const { id } = JSON.parse(params.get('user'));
      if (Number.isSafeInteger(id) && id > 0) return id;
    } catch {
      return;
    }
  };
}
