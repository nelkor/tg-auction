import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { BidError } from './store.js';

const assets = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/config.js': ['config.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
  '/assets/hero.png': ['assets/hero.png', 'image/png'],
  '/assets/components.png': ['assets/components.png', 'image/png'],
};

class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function json(response, status, body) {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  response.end(JSON.stringify(body));
}

async function readJson(request) {
  if (request.headers['content-type']?.split(';')[0].trim() !== 'application/json') {
    throw new RequestError(415, 'Ожидается запрос в формате JSON.');
  }

  let length = 0;
  const chunks = [];
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    length += chunk.length;
    if (length > 2048) {
      request.resume();
      throw new RequestError(413, 'Запрос слишком большой.');
    }
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new RequestError(400, 'Некорректный формат запроса.');
  }
}

function bidInput(body) {
  if (
    typeof body?.lotId !== 'string' ||
    typeof body.requestId !== 'string' ||
    !/^[a-f0-9-]{36}$/i.test(body.requestId) ||
    !Number.isSafeInteger(body.amount) ||
    body.amount < 1 || body.amount > 1000000000
  ) {
    throw new RequestError(400, 'Введите сумму от 1 до 1 000 000 000 ₽ целым числом.');
  }
  return body;
}

export function createHttpServer({ store, authenticate, bot, appOrigin }) {
  const staticFiles = new Map(Object.entries(assets).map(([url, [file, type]]) => [
    url, { type, data: readFileSync(new URL(`../public/${file}`, import.meta.url)) },
  ]));

  return createServer(async (request, response) => {
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('Content-Security-Policy', [
      "default-src 'self'", "script-src 'self' https://telegram.org", "style-src 'self'",
      "img-src 'self'", "connect-src 'self'", "base-uri 'none'", "form-action 'self'",
    ].join('; '));

    const path = request.url.split('?')[0];
    if (appOrigin && path.startsWith('/api/')) {
      response.setHeader('Vary', 'Origin');
      if (request.headers.origin === appOrigin) {
        response.setHeader('Access-Control-Allow-Origin', appOrigin);
        if (request.method === 'OPTIONS') {
          response.writeHead(204, {
            'Access-Control-Allow-Methods': 'GET, POST',
            'Access-Control-Allow-Headers': 'Authorization, Content-Type',
          });
          return response.end();
        }
      }
    }
    const route = `${request.method} ${path}`;
    try {
      if (route === 'GET /healthz') return json(response, 200, { ok: true });
      if (route === 'GET /api/lots') {
        return json(response, 200, { lots: store.listLots(), now: Date.now() });
      }

      if (['GET /api/bids', 'POST /api/bids', 'POST /api/report'].includes(route)) {
        if (!bot) throw new RequestError(503, 'Ставки доступны в настроенном Telegram Mini App.');
        const userId = authenticate(request.headers.authorization);
        if (!userId) throw new RequestError(401, 'Откройте витрину заново из чата с ботом в Telegram.');

        if (route === 'GET /api/bids') {
          const now = Date.now();
          return json(response, 200, { ...store.account(userId, now), now });
        }
        if (route === 'POST /api/bids') {
          store.placeBid(userId, bidInput(await readJson(request)));
          const now = Date.now();
          return json(response, 201, { ...store.account(userId, now), lots: store.listLots(), now });
        }
        try {
          await bot.sendReport(userId);
          return json(response, 200, { ok: true });
        } catch (error) {
          if ([400, 403].includes(error.error_code)) {
            throw new RequestError(409, 'Запустите бота командой /start, чтобы получать сообщения.');
          }
          if (error.error_code === 429) throw new RequestError(429, 'Подождите немного и запросите отчёт снова.');
          throw error;
        }
      }

      const file = staticFiles.get(path);
      if (file && ['GET', 'HEAD'].includes(request.method)) {
        response.writeHead(200, {
          'Content-Type': file.type,
          'Content-Length': file.data.length,
          'Cache-Control': path.startsWith('/assets/') ? 'public, max-age=86400' : 'no-cache',
        });
        return response.end(request.method === 'HEAD' ? undefined : file.data);
      }
      return json(response, 404, { error: 'Страница не найдена.' });
    } catch (error) {
      if (error instanceof RequestError) return json(response, error.status, { error: error.message });
      if (error instanceof BidError) return json(response, 409, { error: error.message });
      console.error('Ошибка HTTP:', error.error_code ?? error.code ?? error.name);
      return json(response, 500, { error: 'Не удалось выполнить запрос. Попробуйте позже.' });
    }
  });
}
