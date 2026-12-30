require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { execFile, spawn } = require('child_process');
const {
  Client,
  GatewayIntentBits,
  REST,
  Routes,
  Events,
  SlashCommandBuilder,
  PermissionFlagsBits,
  EmbedBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  StringSelectMenuBuilder
} = require('discord.js');
const {
  joinVoiceChannel,
  createAudioPlayer,
  createAudioResource,
  AudioPlayerStatus,
  StreamType,
  NoSubscriberBehavior,
  entersState,
  VoiceConnectionStatus
} = require('@discordjs/voice');

// ===================== Store (بيانات مستقلة لكل سيرفر) =====================
const DATA_DIR = path.join(process.cwd(), 'data');
const GUILDS_FILE = path.join(DATA_DIR, 'guilds.json');

function ensureStore() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!fs.existsSync(GUILDS_FILE)) fs.writeFileSync(GUILDS_FILE, '{}', 'utf8');
}

function loadGuilds() {
  ensureStore();
  try {
    return JSON.parse(fs.readFileSync(GUILDS_FILE, 'utf8'));
  } catch {
    return {};
  }
}

function saveGuilds(data) {
  ensureStore();
  fs.writeFileSync(GUILDS_FILE, JSON.stringify(data, null, 2), 'utf8');
}

function getGuildConfig(guildId) {
  const all = loadGuilds();
  if (!all[guildId]) {
    all[guildId] = { bannerUrl: null, loopMode: 'off', filter: 'none' };
    saveGuilds(all);
  }
  return all[guildId];
}

function setGuildConfig(guildId, patch) {
  const all = loadGuilds();
  all[guildId] = {
    ...(all[guildId] || { bannerUrl: null, loopMode: 'off', filter: 'none' }),
    ...patch
  };
  saveGuilds(all);
  return all[guildId];
}

// ===================== Slash Commands =====================
const slashCommands = [
  new SlashCommandBuilder()
    .setName('setbanner')
    .setDescription('تغيير صورة البنر الخاصة بهذا السيرفر فقط')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .addAttachmentOption((opt) =>
      opt.setName('image').setDescription('ارفع صورة البنر').setRequired(false)
    )
    .addStringOption((opt) =>
      opt.setName('url').setDescription('أو ضع رابط صورة مباشر').setRequired(false)
    ),
  new SlashCommandBuilder()
    .setName('resetbanner')
    .setDescription('إزالة صورة البنر المخصصة لهذا السيرفر')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild),
  new SlashCommandBuilder()
    .setName('play')
    .setDescription('تشغيل مقطع صوتي من يوتيوب بعنوان تقريبي أو رابط')
    .addStringOption((opt) =>
      opt.setName('query').setDescription('اسم المقطع أو الرابط').setRequired(true)
    ),
  new SlashCommandBuilder().setName('skip').setDescription('تخطي المقطع الحالي'),
  new SlashCommandBuilder().setName('stop').setDescription('إيقاف التشغيل ومسح القائمة'),
  new SlashCommandBuilder().setName('queue').setDescription('عرض قائمة الانتظار'),
  new SlashCommandBuilder()
    .setName('volume')
    .setDescription('تغيير مستوى الصوت (1-100)')
    .addIntegerOption((opt) =>
      opt.setName('level').setDescription('النسبة').setMinValue(1).setMaxValue(100).setRequired(true)
    )
].map((c) => c.toJSON());

// ===================== UI =====================
const FILTERS = [
  { label: 'Clear Filters', value: 'none', description: 'Remove all audio effects' },
  { label: 'BassBoost', value: 'bassboost', description: 'Boost the bass' },
  { label: 'Nightcore', value: 'nightcore', description: 'Speed up and higher pitch' },
  { label: 'Vaporwave', value: 'vaporwave', description: 'Slow down and lower pitch' },
  { label: '8D', value: '8d', description: '3D Audio Effect' },
  { label: 'Karaoke', value: 'karaoke', description: 'Remove vocals' }
];

function buildNowPlayingEmbed(track, state, config, isPaused = false) {
  const embed = new EmbedBuilder()
    .setColor(isPaused ? '#f59e0b' : '#eab308')
    .setAuthor({ name: isPaused ? 'Paused' : 'Now Playing' })
    .setTitle(track.title)
    .addFields(
      { name: 'Artist', value: `\`${track.artist || 'Unknown'}\``, inline: false },
      { name: 'Duration', value: `\`${track.duration || 'N/A'}\``, inline: false },
      { name: 'Requested By', value: `\`${track.requestedBy}\``, inline: false }
    )
    .setFooter({ text: `WZ Music • Queue: ${state.tracks.length} • Loop: ${config.loopMode}` })
    .setTimestamp();

  if (track.thumbnail) embed.setThumbnail(track.thumbnail);
  if (config.bannerUrl) embed.setImage(config.bannerUrl);
  return embed;
}

function buildQueueEmbed(state, config) {
  const embed = new EmbedBuilder().setColor('#eab308').setTitle('🎶 Queue');
  const lines = [];

  if (state.current) {
    lines.push(`**Now:** ${state.current.title} (\`${state.current.duration}\`)`);
  }

  if (state.tracks.length > 0) {
    const upcoming = state.tracks
      .slice(0, 10)
      .map((t, i) => `\`${i + 1}.\` ${t.title} (\`${t.duration}\`)`)
      .join('\n');
    lines.push(`\n**Up Next:**\n${upcoming}`);
  } else {
    lines.push('\n*No upcoming tracks.*');
  }

  embed.setDescription(lines.join('\n'));
  embed.setFooter({
    text: `WZ Music • Total queued: ${state.tracks.length} • Filter: ${config.filter}`
  });
  if (config.bannerUrl) embed.setImage(config.bannerUrl);
  return embed;
}

function buildControls(isPaused = false, currentFilter = 'none') {
  const row1 = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId('wz_pause_resume')
      .setLabel(isPaused ? 'Resume' : 'Pause')
      .setEmoji(isPaused ? '▶️' : '⏸️')
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId('wz_skip')
      .setLabel('Skip')
      .setEmoji('⏭️')
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId('wz_stop_clear')
      .setLabel('Stop')
      .setStyle(ButtonStyle.Danger),
    new ButtonBuilder()
      .setCustomId('wz_loop')
      .setLabel('Loop')
      .setEmoji('🔁')
      .setStyle(ButtonStyle.Secondary)
  );

  const row2 = new ActionRowBuilder().addComponents(
    new StringSelectMenuBuilder()
      .setCustomId('wz_filter')
      .setPlaceholder('Select an Audio Filter')
      .addOptions(
        FILTERS.map((f) => ({
          label: f.label,
          value: f.value,
          description: f.description,
          default: f.value === currentFilter
        }))
      )
  );

  return [row1, row2];
}

// ===================== Player (yt-dlp المحلي + Cookies + بحث متعدد) =====================
const LOCAL_YTDLP = path.join(process.cwd(), 'bin', 'yt-dlp');
const YTDLP_PATH = fs.existsSync(LOCAL_YTDLP) ? LOCAL_YTDLP : 'yt-dlp';
const COOKIES_PATH = path.join(process.cwd(), 'cookies.txt');
const HAS_COOKIES = fs.existsSync(COOKIES_PATH);
const queues = new Map();
const letterGames = new Map();

function withCookies(args) {
  if (HAS_COOKIES && !args.includes('--cookies')) {
    return ['--cookies', COOKIES_PATH, ...args];
  }
  return args;
}

function formatDuration(sec) {
  const total = Number(sec || 0);
  if (!total) return 'Live';
  const mins = Math.floor(total / 60);
  const rem = String(total % 60).padStart(2, '0');
  return `${mins}:${rem}`;
}

function killActiveProc(state) {
  if (state.activeProc && !state.activeProc.killed) {
    try {
      state.activeProc.kill('SIGKILL');
    } catch {}
  }
  state.activeProc = null;
  if (state.streamTimer) {
    clearTimeout(state.streamTimer);
    state.streamTimer = null;
  }
}

function getQueue(guildId) {
  if (!queues.has(guildId)) {
    const player = createAudioPlayer({
      behaviors: { noSubscriber: NoSubscriberBehavior.Pause }
    });

    const state = {
      guildId,
      connection: null,
      player,
      textChannel: null,
      tracks: [],
      current: null,
      playing: false,
      volume: 1.0,
      activeProc: null,
      streamTimer: null
    };

    player.on(AudioPlayerStatus.Idle, () => {
      if (!state.playing) return;
      killActiveProc(state);
      state.playing = false;
      playNext(guildId).catch((err) => console.error(`[${guildId}] playNext error:`, err.message));
    });

    player.on('error', async (err) => {
      killActiveProc(state);
      state.playing = false;
      console.error(`[${guildId}] AudioPlayer error:`, err.message);
      if (state.textChannel) {
        await state.textChannel
          .send('❌ تعذر فك/تشغيل الصوت. جاري الانتقال للتالي...')
          .catch(() => {});
      }
      playNext(guildId).catch(() => {});
    });

    queues.set(guildId, state);
  }
  return queues.get(guildId);
}

function execYtDlp(args, timeout = 25000) {
  return new Promise((resolve, reject) => {
    execFile(
      YTDLP_PATH,
      withCookies(args),
      { maxBuffer: 15 * 1024 * 1024, timeout },
      (err, stdout, stderr) => {
        if (err) return reject(new Error(stderr || err.message));
        resolve(stdout);
      }
    );
  });
}

async function searchTrack(query, requestedBy) {
  const trimmed = query.trim();
  const isUrl = /^https?:\/\//i.test(trimmed);
  const target = isUrl ? trimmed : `ytsearch5:${trimmed}`;

  const raw = await execYtDlp([
    '--flat-playlist',
    '--dump-single-json',
    '--no-warnings',
    '--skip-download',
    target
  ]);

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('تعذر قراءة نتائج البحث.');
  }

  const entries = Array.isArray(parsed.entries) ? parsed.entries.filter(Boolean) : [parsed];
  if (!entries.length) throw new Error('No results');

  const clients = ['web,mweb', 'android,web', 'tv_embedded'];

  for (const item of entries) {
    const videoUrl = item.webpage_url || item.original_url || item.url || (item.id ? `https://www.youtube.com/watch?v=${item.id}` : null);
    if (!videoUrl) continue;

    for (const clientName of clients) {
      try {
        const infoJson = await execYtDlp(
          [
            '--extractor-args',
            `youtube:player_client=${clientName}`,
            '--no-playlist',
            '--no-warnings',
            '--skip-download',
            '-f',
            'bestaudio[acodec=opus]/bestaudio[ext=webm]/bestaudio/best',
            '-J',
            videoUrl
          ],
          20000
        );
        const info = JSON.parse(infoJson);
        const streamUrl = info.url || null;
        if (!streamUrl) continue;

        const isWebmOpus =
          typeof streamUrl === 'string' &&
          (streamUrl.includes('mime=audio%2Fwebm') || info.acodec === 'opus');

        return {
          title: info.title || item.title || trimmed,
          artist: info.uploader || info.channel || item.uploader || 'Unknown',
          duration: formatDuration(info.duration || item.duration),
          url: info.webpage_url || videoUrl,
          streamUrl,
          playerClient: clientName,
          isWebmOpus,
          thumbnail: info.thumbnail || item.thumbnails?.[0]?.url || null,
          requestedBy
        };
      } catch {
        // جرّب العميل أو النتيجة التالية
      }
    }
  }

  throw new Error('تعذر العثور على مقطع متاح للتشغيل.');
}

function createAudioStream(state, track) {
  killActiveProc(state);
  const source = track.streamUrl || track.url;
  const args = [
    '--extractor-args',
    `youtube:player_client=${track.playerClient || 'web,mweb'}`,
    '-f',
    'bestaudio[acodec=opus]/bestaudio[ext=webm]/bestaudio/best',
    '-o',
    '-',
    '--quiet',
    '--no-part',
    '--no-playlist',
    source
  ];

  const proc = spawn(YTDLP_PATH, withCookies(args), { stdio: ['ignore', 'pipe', 'pipe'] });
  state.activeProc = proc;
  state.streamTimer = setTimeout(() => killActiveProc(state), 20 * 60 * 1000);

  proc.stderr.on('data', (chunk) => {
    const msg = chunk.toString().trim();
    if (msg) console.error('[yt-dlp stream]', msg);
  });

  proc.on('close', () => {
    if (state.activeProc === proc) state.activeProc = null;
    if (state.streamTimer) {
      clearTimeout(state.streamTimer);
      state.streamTimer = null;
    }
  });

  const resource = createAudioResource(proc.stdout, {
    inputType: track.isWebmOpus ? StreamType.WebmOpus : StreamType.Arbitrary,
    inlineVolume: true
  });
  resource.volume?.setVolume(state.volume);
  return resource;
}

async function ensureVoice(guild, voiceChannel, state) {
  if (!state.connection || state.connection.state.status === VoiceConnectionStatus.Destroyed) {
    state.connection = joinVoiceChannel({
      channelId: voiceChannel.id,
      guildId: guild.id,
      adapterCreator: guild.voiceAdapterCreator,
      selfDeaf: true
    });
    state.connection.subscribe(state.player);

    state.connection.on(VoiceConnectionStatus.Disconnected, async () => {
      try {
        await Promise.race([
          entersState(state.connection, VoiceConnectionStatus.Signalling, 5000),
          entersState(state.connection, VoiceConnectionStatus.Connecting, 5000)
        ]);
      } catch {
        clearGuildQueue(guild.id);
      }
    });
  }

  if (state.connection.state.status !== VoiceConnectionStatus.Ready) {
    await entersState(state.connection, VoiceConnectionStatus.Ready, 15000);
  }
}

async function playNext(guildId) {
  const state = getQueue(guildId);
  const config = getGuildConfig(guildId);

  if (config.loopMode === 'track' && state.current) {
    state.tracks.unshift(state.current);
  } else if (config.loopMode === 'queue' && state.current) {
    state.tracks.push(state.current);
  }

  const next = state.tracks.shift();
  if (!next) {
    state.current = null;
    state.playing = false;
    killActiveProc(state);
    if (state.textChannel) {
      await state.textChannel.send('🎶 Queue has ended.').catch(() => {});
    }
    return;
  }

  state.current = next;
  state.playing = true;

  const resource = createAudioStream(state, next);
  state.player.play(resource);

  if (state.textChannel) {
    await state.textChannel
      .send({
        embeds: [buildNowPlayingEmbed(next, state, config, false), buildQueueEmbed(state, config)],
        components: buildControls(false, config.filter)
      })
      .catch(() => {});
  }
}

async function enqueueTrack({ guild, member, channel, authorTag, query, onStatus, onReply }) {
  const voiceChannel = member?.voice?.channel;
  if (!voiceChannel) return onReply('⚠️ ادخل روم صوتي أولاً.');

  const state = getQueue(guild.id);
  state.textChannel = channel;

  await onStatus(`🔎 جاري البحث عن: **${query}**...`);
  const track = await searchTrack(query, authorTag);

  await ensureVoice(guild, voiceChannel, state);

  const position = state.tracks.length + (state.current ? 1 : 0) + 1;
  state.tracks.push(track);

  await onStatus(`✅ **Added to queue** • Position: \`#${position}\` — **${track.title}**`);

  if (!state.playing) {
    await playNext(guild.id);
  }
}

function togglePause(guildId) {
  const state = getQueue(guildId);
  if (!state.current) return { ok: false };
  if (state.player.state.status === AudioPlayerStatus.Paused) {
    state.player.unpause();
    return { ok: true, paused: false };
  }
  state.player.pause();
  return { ok: true, paused: true };
}

function clearGuildQueue(guildId) {
  const state = getQueue(guildId);
  state.tracks = [];
  state.current = null;
  state.playing = false;
  killActiveProc(state);
  state.player.stop(true);
  if (state.connection) {
    state.connection.destroy();
    state.connection = null;
  }
}

// ===================== Discord Client =====================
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
      await rest.put(Routes.applicationCommands(clientId), { body: slashCommands });
      console.log('✅ تم تسجيل أوامر السلاش (البنر + الموسيقى)');
    } catch (e) {
      console.error('❌ فشل تسجيل أوامر السلاش:', e.message);
    }
  }
});

client.on(Events.MessageCreate, async (message) => {
  if (!message.guild || message.author.bot) return;
  const content = message.content.trim();

  // لعبة حروف
  const activeGame = letterGames.get(message.channel.id);
  if (activeGame && !content.startsWith('حروف')) {
    const firstChar = content.replace(/^[^\p{L}]+/u, '')[0];
    if (firstChar && firstChar === activeGame.letter) {
      letterGames.delete(message.channel.id);
      return message.reply(`🏆 أحسنت يا ${message.author}! أول إجابة صحيحة بحرف **${activeGame.letter}**.`);
    }
  }

  if (content === 'حروف') {
    const letters = ['أ', 'ب', 'ت', 'ث', 'ج', 'ح', 'د', 'ر', 'س', 'ش', 'ع', 'ف', 'ق', 'ك', 'ل', 'م', 'ن', 'ه'];
    const letter = letters[Math.floor(Math.random() * letters.length)];
    letterGames.set(message.channel.id, { letter, startedAt: Date.now() });
    const embed = new EmbedBuilder()
      .setColor('#eab308')
      .setTitle('🔤 لعبة الحروف')
      .setDescription(`أول من يكتب كلمة تبدأ بحرف **${letter}** يفوز!`)
      .setFooter({ text: 'WZ Games' });
    return message.reply({ embeds: [embed] });
  }

  if (content.startsWith('setavatar') || content.startsWith('تغيير_صورة')) {
    if (!message.member?.permissions.has(PermissionFlagsBits.ManageGuild)) {
      return message.reply('⚠️ تحتاج صلاحية Manage Guild.');
    }
    const parts = content.split(/\s+/);
    const url = message.attachments.first()?.url || parts[1];
    if (!url || !/^https?:\/\//i.test(url)) {
      return message.reply('⚠️ أرفق صورة أو ضع رابط صورة مباشر.');
    }
    try {
      await client.user.setAvatar(url);
      return message.reply('✅ تم تحديث صورة البوت.');
    } catch (e) {
      return message.reply(`❌ تعذر تغيير الصورة: ${e.message}`);
    }
  }

  if (content === 'ش' || content.startsWith('ش ')) {
    const query = content.slice(1).trim();
    if (!query) return message.reply('❗ اكتب اسم الأغنية أو الرابط بعد `ش`.');
    const statusMsg = await message.reply(`🔎 جاري البحث عن: **${query}**...`);
    return enqueueTrack({
      guild: message.guild,
      member: message.member,
      channel: message.channel,
      authorTag: message.author.tag,
      query,
      onStatus: (txt) => statusMsg.edit({ content: txt }).catch(() => {}),
      onReply: (txt) => message.reply(txt)
    }).catch((err) => {
      console.error('[ش error]', err.message);
      return statusMsg.edit({ content: '❌ تعذر العثور على المقطع أو تشغيله.' }).catch(() => {});
    });
  }

  if (content === 'و') {
    const res = togglePause(message.guild.id);
    if (!res.ok) return message.reply('⚠️ لا توجد أغنية قيد التشغيل.');
    return message.reply(res.paused ? '⏸️ تم إيقاف الأغنية مؤقتاً.' : '▶️ تم استئناف التشغيل.');
  }

  if (content === 'ي') {
    clearGuildQueue(message.guild.id);
    return message.reply('🗑️ تم حذف قائمة التشغيل بالكامل.');
  }
});

client.on(Events.InteractionCreate, async (interaction) => {
  if (interaction.isChatInputCommand()) {
    if (!interaction.guildId) return;
    const guildId = interaction.guildId;
    const state = getQueue(guildId);
    const config = getGuildConfig(guildId);

    if (interaction.commandName === 'setbanner') {
      const attachment = interaction.options.getAttachment('image');
      const urlOpt = interaction.options.getString('url');
      const finalUrl = attachment?.url || urlOpt?.trim();

      if (!finalUrl || !/^https?:\/\//i.test(finalUrl)) {
        return interaction.reply({ content: '⚠️ ارفع صورة أو ضع رابط صورة صحيح.', ephemeral: true });
      }

      setGuildConfig(guildId, { bannerUrl: finalUrl });
      return interaction.reply({ content: `✅ تم تحديث بنر هذا السيرفر بنجاح:\n${finalUrl}` });
    }

    if (interaction.commandName === 'resetbanner') {
      setGuildConfig(guildId, { bannerUrl: null });
      return interaction.reply({ content: '🗑️ تم حذف بنر هذا السيرفر.' });
    }

    if (interaction.commandName === 'play') {
      const query = interaction.options.getString('query', true);
      await interaction.deferReply();
      try {
        await enqueueTrack({
          guild: interaction.guild,
          member: interaction.member,
          channel: interaction.channel,
          authorTag: interaction.user.tag,
          query,
          onStatus: (txt) => interaction.editReply({ content: txt }).catch(() => {}),
          onReply: (txt) => interaction.editReply({ content: txt })
        });
      } catch (err) {
        console.error('[/play error]', err.message);
        await interaction.editReply({ content: '❌ تعذر العثور على المقطع أو تشغيله.' });
      }
      return;
    }

    if (interaction.commandName === 'skip') {
      if (!state.current) return interaction.reply({ content: '⚠️ لا يوجد مقطع حالي.', ephemeral: true });
      state.player.stop(true);
      return interaction.reply('⏭️ تم التخطي.');
    }

    if (interaction.commandName === 'stop') {
      clearGuildQueue(guildId);
      return interaction.reply('🗑️ تم إيقاف التشغيل وحذف القائمة.');
    }

    if (interaction.commandName === 'queue') {
      return interaction.reply({ embeds: [buildQueueEmbed(state, config)] });
    }

    if (interaction.commandName === 'volume') {
      const level = interaction.options.getInteger('level', true);
      state.volume = level / 100;
      if (state.player.state.resource?.volume) {
        state.player.state.resource.volume.setVolume(state.volume);
      }
      return interaction.reply(`🔊 تم ضبط الصوت على **${level}%**.`);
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
      const nextLoop = order[(order.indexOf(config.loopMode) + 1) % order.length];
      setGuildConfig(guildId, { loopMode: nextLoop });
      await interaction.reply({ content: `🔁 وضع التكرار: **${nextLoop}**`, ephemeral: true });
    }
  }

  if (interaction.isStringSelectMenu() && interaction.customId === 'wz_filter') {
    const guildId = interaction.guildId;
    if (!guildId) return;
    const filter = interaction.values[0];
    setGuildConfig(guildId, { filter });
    await interaction.reply({
      content: `🎛️ تم اختيار الفلتر: **${filter}** (يتطلب توفر ffmpeg على الاستضافة لتطبيقه صوتياً).`,
      ephemeral: true
    });
  }
});

client.login(process.env.DISCORD_TOKEN);
