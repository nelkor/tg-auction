import { createBot } from './bot.js';
import { createHttpServer } from './http.js';
import { openStore } from './store.js';
import { createTelegramAuth } from './telegram-auth.js';

const token = process.env.BOT_TOKEN?.trim();
const appUrl = process.env.APP_URL?.trim();
if (token && !appUrl) throw new Error('Задайте APP_URL для Telegram-бота.');
let appOrigin;
if (appUrl) {
  const url = new URL(appUrl);
  if (url.protocol !== 'https:' || url.href !== `${url.origin}${url.pathname}`) {
    throw new Error('APP_URL должен быть публичным HTTPS-адресом витрины без учётных данных, параметров и фрагмента.');
  }
  appOrigin = url.origin;
}

const store = openStore(process.env.DATABASE_PATH || 'data/auction.sqlite');
const bot = token ? createBot(token, appUrl, store) : undefined;
const authenticate = token ? createTelegramAuth(token) : undefined;
const server = createHttpServer({ store, authenticate, bot, appOrigin });
const port = Number(process.env.PORT || 3000);
const notificationSignal = new AbortController();

let stopping = false;
let timer;
let delivery;
function scheduleNotifications(delay = 1000) {
  if (stopping) return;
  timer = setTimeout(() => {
    delivery = bot.deliverNotifications(notificationSignal.signal)
      .catch((error) => console.error('Ошибка очереди уведомлений:', error.code ?? error.name))
      .then((retryDelay) => scheduleNotifications(retryDelay));
  }, delay);
}

async function shutdown(exitCode = 0) {
  if (stopping) return;
  stopping = true;
  process.exitCode = exitCode;
  clearTimeout(timer);
  notificationSignal.abort();
  const results = await Promise.allSettled([
    new Promise((resolve) => server.close(resolve)),
    bot?.stop(),
    delivery,
  ]);
  if (results.some(({ status }) => status === 'rejected')) process.exitCode = 1;
  store.close();
}

process.once('SIGINT', () => void shutdown());
process.once('SIGTERM', () => void shutdown());
server.on('error', (error) => {
  console.error('Не удалось запустить HTTP-сервер:', error.code ?? error.name);
  void shutdown(1);
});
server.listen(port, '0.0.0.0', () => {
  console.log(`Витрина открыта на порту ${server.address().port}`);
  if (!bot) return;
  scheduleNotifications();
  bot.start().catch((error) => {
    console.error('Telegram-бот остановлен:', error.error_code ?? error.name);
    void shutdown(1);
  });
});
