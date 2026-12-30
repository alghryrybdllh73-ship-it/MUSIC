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

// ===================== Slash Commands (أوامر البنر) =====================
const bannerCommands = [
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
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
].map((c) => c.toJSON());

// ===================== UI (البطاقات، القائمة، الأزرار، الفلاتر) =====================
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

// ===================== Player (yt-dlp المحلي + بث سريع) =====================
const LOCAL_YTDLP = path.join(process.cwd(), 'bin', 'yt-dlp');
const YTDLP_PATH = fs.existsSync(LOCAL_YTDLP) ? LOCAL_YTDLP : 'yt-dlp';
const queues = new Map();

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
          .send('❌ تعذر فك/تشغيل الصوت (قد يحتاج ffmpeg أو مكتبة opus). جاري الانتقال للتالي...')
          .catch(() => {});
      }
      playNext(guildId).catch(() => {});
    });

    queues.set(guildId, state);
  }
  return queues.get(guildId);
}

function searchTrack(query, requestedBy) {
  const trimmed = query.trim();
  const isUrl = /^https?:\/\//i.test(trimmed);
  const target = isUrl ? trimmed : `ytsearch1:${trimmed}`;

  return new Promise((resolve, reject) => {
    execFile(
      YTDLP_PATH,
      [
        '--dump-single-json',
        '--no-playlist',
        '--no-warnings',
        '--skip-download',
        '-f',
        'bestaudio[acodec=opus]/bestaudio[ext=webm]/bestaudio/best',
        target
      ],
      { maxBuffer: 10 * 1024 * 1024, timeout: 20000 },
      (err, stdout, stderr) => {
        if (err) {
          console.error('[yt-dlp search]', stderr || err.message);
          return reject(err);
        }
        let data;
        try {
          data = JSON.parse(stdout);
        } catch (e) {
          return reject(e);
        }
        const item = Array.isArray(data.entries) ? data.entries[0] : data;
        if (!item) return reject(new Error('No results'));

        const streamUrl = item.url || null;
        const isWebmOpus =
          typeof streamUrl === 'string' &&
          (streamUrl.includes('mime=audio%2Fwebm') || item.acodec === 'opus');

        resolve({
          title: item.title || query,
          artist: item.uploader || item.channel || 'Unknown',
          duration: formatDuration(item.duration),
          url: item.webpage_url || item.original_url || item.url,
          streamUrl,
          isWebmOpus,
          thumbnail: item.thumbnail || null,
          requestedBy
        });
      }
    );
  });
}

function createAudioStream(state, track) {
  killActiveProc(state);
  const source = track.streamUrl || track.url;
  const proc = spawn(
    YTDLP_PATH,
    [
      '-f',
      'bestaudio[acodec=opus]/bestaudio[ext=webm]/bestaudio/best',
      '-o',
      '-',
      '--quiet',
      '--no-part',
      '--no-playlist',
      source
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] }
  );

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

  return createAudioResource(proc.stdout, {
    inputType: track.isWebmOpus ? StreamType.WebmOpus : StreamType.Arbitrary,
    inlineVolume: false
  });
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

async function enqueueAndPlay(message, query) {
  const voiceChannel = message.member?.voice?.channel;
  if (!voiceChannel) return message.reply('⚠️ ادخل روم صوتي أولاً.');

  const state = getQueue(message.guild.id);
  state.textChannel = message.channel;

  const statusMsg = await message.reply(`🔎 جاري البحث عن: **${query}**...`);
  const track = await searchTrack(query, message.author.tag);

  await ensureVoice(message.guild, voiceChannel, state);

  const position = state.tracks.length + (state.current ? 1 : 0) + 1;
  state.tracks.push(track);

  await statusMsg
    .edit({ content: `✅ **Added to queue** • Position: \`#${position}\` — **${track.title}**` })
    .catch(() => {});

  if (!state.playing) {
    await playNext(message.guild.id);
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

  if (content === 'ش' || content.startsWith('ش ')) {
    const query = content.slice(1).trim();
    if (!query) return message.reply('❗ اكتب اسم الأغنية أو الرابط بعد `ش`.');
    return enqueueAndPlay(message, query).catch((err) => {
      console.error('[ش error]', err.message);
      return message.reply('❌ تعذر العثور على المقطع أو تشغيله.');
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

    if (interaction.commandName === 'setbanner') {
      const attachment = interaction.options.getAttachment('image');
      const urlOpt = interaction.options.getString('url');
      const finalUrl = attachment?.url || urlOpt?.trim();

      if (!finalUrl || !/^https?:\/\//i.test(finalUrl)) {
        return interaction.reply({ content: '⚠️ ارفع صورة أو ضع رابط صورة صحيح.', ephemeral: true });
      }

      setGuildConfig(interaction.guildId, { bannerUrl: finalUrl });
      return interaction.reply({ content: `✅ تم تحديث بنر هذا السيرفر بنجاح:\n${finalUrl}` });
    }

    if (interaction.commandName === 'resetbanner') {
      setGuildConfig(interaction.guildId, { bannerUrl: null });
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
