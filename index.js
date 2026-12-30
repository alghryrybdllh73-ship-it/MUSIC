require('dotenv').config();
const { Client, GatewayIntentBits, REST, Routes, Events } = require('discord.js');
const { bannerCommands } = require('./src/commands');
const { getGuildConfig, setGuildBanner } = require('./src/store');
const {
  getQueue,
  enqueueAndPlay,
  togglePause,
  clearGuildQueue
} = require('./src/player');
const { buildNowPlayingEmbed, buildControls } = require('./src/ui');

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildVoiceStates,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent
  ]
});

client.once(Events.ClientReady, async (c) => {
  console.log(`🎵 شغال البوت: ${c.user.tag}`);

  const token = process.env.DISCORD_TOKEN;
  const clientId = process.env.CLIENT_ID || c.user.id;
  if (token && clientId) {
    try {
      const rest = new REST({ version: '10' }).setToken(token);
      await rest.put(Routes.applicationCommands(clientId), { body: bannerCommands });
      console.log('✅ تم تسجيل أوامر البنر (setbanner / resetbanner)');
    } catch (e) {
      console.error('❌ فشل تسجيل أوامر السلاش:', e.message);
    }
  }
});

client.on(Events.MessageCreate, async (message) => {
  if (!message.guild || message.author.bot) return;
  const content = message.content.trim();

  // ش <اسم الأغنية أو الرابط>
  if (content === 'ش' || content.startsWith('ش ')) {
    const query = content.slice(1).trim();
    if (!query) return message.reply('❗ اكتب اسم الأغنية أو الرابط بعد `ش`.');
    return enqueueAndPlay(message, query).catch((err) => {
      console.error('[ش error]', err.message);
      return message.reply('❌ تعذر العثور على المقطع أو تشغيله.');
    });
  }

  // و -> إيقاف مؤقت / استئناف
  if (content === 'و') {
    const res = togglePause(message.guild.id);
    if (!res.ok) return message.reply('⚠️ لا توجد أغنية قيد التشغيل.');
    return message.reply(res.paused ? '⏸️ تم إيقاف الأغنية مؤقتاً.' : '▶️ تم استئناف التشغيل.');
  }

  // ي -> حذف القائمة بالكامل
  if (content === 'ي') {
    clearGuildQueue(message.guild.id);
    return message.reply('🗑️ تم حذف قائمة التشغيل بالكامل.');
  }
});

client.on(Events.InteractionCreate, async (interaction) => {
  if (interaction.isChatInputCommand()) {
    if (!interaction.guildId) return;

    if (interaction.commandName === 'setbanner') {
      const attachment = interaction.options.getAttachment('image');
      const urlOpt = interaction.options.getString('url');
      const finalUrl = attachment?.url || urlOpt?.trim();

      if (!finalUrl || !/^https?:\/\//i.test(finalUrl)) {
        return interaction.reply({ content: '⚠️ ارفع صورة أو ضع رابط صورة صحيح.', ephemeral: true });
      }

      setGuildBanner(interaction.guildId, finalUrl);
      return interaction.reply({ content: `✅ تم تحديث بنر هذا السيرفر بنجاح:\n${finalUrl}` });
    }

    if (interaction.commandName === 'resetbanner') {
      setGuildBanner(interaction.guildId, null);
      return interaction.reply({ content: '🗑️ تم حذف بنر هذا السيرفر.' });
    }
  }

  if (interaction.isButton()) {
    const guildId = interaction.guildId;
    if (!guildId) return;
    const state = getQueue(guildId);
    const config = getGuildConfig(guildId);

    if (interaction.customId === 'wz_pause_resume') {
      const res = togglePause(guildId);
      if (!res.ok) return interaction.reply({ content: '⚠️ لا يوجد تشغيل حالي.', ephemeral: true });
      await interaction.update({
        embeds: state.current ? [buildNowPlayingEmbed(state.current, state, config, res.paused)] : [],
        components: buildControls(res.paused, config.filter)
      });
    } else if (interaction.customId === 'wz_skip') {
      state.player.stop(true);
      await interaction.reply({ content: '⏭️ تم التخطي.', ephemeral: true });
    } else if (interaction.customId === 'wz_stop_clear') {
      clearGuildQueue(guildId);
      await interaction.update({ content: '🗑️ تم إيقاف التشغيل وحذف القائمة.', embeds: [], components: [] });
    } else if (interaction.customId === 'wz_loop') {
      const order = ['off', 'track', 'queue'];
      config.loopMode = order[(order.indexOf(config.loopMode) + 1) % order.length];
      await interaction.reply({ content: `🔁 وضع التكرار: **${config.loopMode}**`, ephemeral: true });
    }
  }

  if (interaction.isStringSelectMenu() && interaction.customId === 'wz_filter') {
    const guildId = interaction.guildId;
    if (!guildId) return;
    const config = getGuildConfig(guildId);
    config.filter = interaction.values[0];
    await interaction.reply({
      content: `🎛️ تم اختيار الفلتر: **${config.filter}** (يتطلب توفر ffmpeg على الاستضافة لتطبيقه صوتياً).`,
      ephemeral: true
    });
  }
});

client.login(process.env.DISCORD_TOKEN);
