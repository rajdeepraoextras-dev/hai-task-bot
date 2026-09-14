// Helper: find your Telegram chat id.
// 1. Create a bot with @BotFather, copy the token.
// 2. Put the token in config.json (telegramBotToken).
// 3. Open your bot in Telegram and send it any message ("hi").
// 4. Run:  npm run telegram-setup
// It prints the chat id(s) that have messaged the bot. Paste into config.json.

import { readFile } from 'node:fs/promises';
import { CONFIG_PATH } from './lib/paths.mjs';
import { pathToFileURL } from 'node:url';

const run = async () => {
  const cfg = JSON.parse(await readFile(CONFIG_PATH, 'utf8'));
  const token = process.argv[2] || cfg.telegramBotToken;
  if (!token || token.startsWith('PASTE')) {
    console.error('Set telegramBotToken in config.json first (or pass it as an argument).');
    process.exit(1);
  }

  const res = await fetch(`https://api.telegram.org/bot${token}/getUpdates`);
  const data = await res.json();
  if (!data.ok) {
    console.error('Telegram API error:', data);
    process.exit(1);
  }
  if (!data.result.length) {
    console.log('No messages yet. Open your bot in Telegram, send it "hi", then run this again.');
    return;
  }

  const seen = new Map();
  for (const u of data.result) {
    const chat = u.message?.chat || u.channel_post?.chat || u.my_chat_member?.chat;
    if (chat) seen.set(chat.id, chat);
  }
  console.log('\nChats that have talked to this bot:');
  for (const [id, chat] of seen) {
    const who = chat.title || [chat.first_name, chat.last_name].filter(Boolean).join(' ') || chat.username || '';
    console.log(`  chat id: ${id}   (${chat.type}${who ? ', ' + who : ''})`);
  }
  console.log('\nPaste the id into config.json as "telegramChatId".\n');
};

// Only run when invoked as a script. Importing this module must not start the
// process's real work: importing watch.mjs once launched a second bot, and
// importing skip-task.mjs killed the test runner via its usage/exit path.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
