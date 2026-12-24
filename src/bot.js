import { Bot, GrammyError, InlineKeyboard } from 'grammy';
import { OPENING_BALANCE } from './store.js';

const rubles = new Intl.NumberFormat('ru-RU', {
  style: 'currency', currency: 'RUB', maximumFractionDigits: 0,
});

export function createBot(token, appUrl, store) {
  const bot = new Bot(token, { client: { timeoutSeconds: 45 } });
  const keyboard = new InlineKeyboard().webApp('Открыть витрину', appUrl);

  function report(userId) {
    const now = Date.now();
    const { bids, balance } = store.account(userId, now);
    const summary = [
      `Доступно — ${rubles.format(balance.available)}`,
      `В резерве — ${rubles.format(balance.reserved)}`,
      `Потрачено — ${rubles.format(balance.spent)}`,
    ].join('\n');
    if (!bids.length) return `${summary}\n\nУ вас пока нет ставок. Выберите лот на витрине, чтобы начать.`;

    const lines = bids.map((bid) => {
      const active = bid.endsAt > now;
      const status = bid.leading
        ? (active ? 'Вы лидируете' : 'Вы выиграли лот')
        : (active ? 'Лидирует другой участник' : 'Лот выиграл другой участник');
      return [
        bid.name,
        `Ваша ставка — ${rubles.format(bid.amount)} · Всего ваших ставок — ${bid.bidCount}`,
        `Лучшая ставка — ${rubles.format(bid.leadingAmount)} · ${status}`,
      ].join('\n');
    });
    return `Мои ставки\n\n${summary}\n\n${lines.join('\n\n')}`;
  }

  const privateChat = bot.chatType('private');
  privateChat.command('start', (ctx) => ctx.reply(
    `Кремний — демо-аукцион комплектующих для ПК. Стартовый баланс — ${rubles.format(OPENING_BALANCE)}. Откройте витрину и выберите лот. Команда /bids покажет ваш баланс и ставки.`,
    { reply_markup: keyboard },
  ));
  privateChat.command('bids', (ctx) => ctx.reply(report(ctx.from.id), { reply_markup: keyboard }));
  bot.catch(({ error }) => console.error('Ошибка обработки сообщения Telegram:', error.error_code ?? error.name));

  async function deliverNotifications(signal) {
    for (let sent = 0; sent < 20 && !signal?.aborted; sent += 1) {
      const item = store.nextNotification();
      if (!item) return;
      try {
        await bot.api.sendMessage(
          item.user_id,
          `Вашу ставку перебили\n\n${item.lot_name}\nВаша ставка — ${rubles.format(item.previous_amount)}\nНовая ставка — ${rubles.format(item.new_amount)}\n\nРезерв по вашей ставке освободился.`,
          { reply_markup: keyboard },
          signal,
        );
      } catch (error) {
        if (signal?.aborted) return;
        if (error instanceof GrammyError && [400, 403].includes(error.error_code)) {
          store.removeNotification(item.id);
          console.warn('Telegram отклонил уведомление', item.id, error.error_code);
          continue;
        }
        const retryAfter = error.parameters?.retry_after;
        const delay = retryAfter ? retryAfter * 1000 : Math.min(3600000, 5000 * 2 ** item.attempts);
        store.postponeNotification(item.id, delay);
        if (retryAfter) return delay;
        continue;
      }
      store.removeNotification(item.id);
    }
  }

  return {
    start: () => bot.start({
      allowed_updates: ['message'],
      async onStart() {
        await bot.api.setMyCommands([
          { command: 'start', description: 'Открыть витрину' },
          { command: 'bids', description: 'Отчёт о моих ставках' },
        ]);
        await bot.api.setChatMenuButton({ menu_button: { type: 'web_app', text: 'Витрина', web_app: { url: appUrl } } });
        console.log('Бот запущен');
      },
    }),
    stop: () => bot.stop(),
    sendReport: (userId) => bot.api.sendMessage(userId, report(userId), { reply_markup: keyboard }),
    deliverNotifications,
  };
}
