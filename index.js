require('dotenv').config({ quiet: true });
const {
  Client,
  GatewayIntentBits,
  REST,
  Routes,
  SlashCommandBuilder,
  EmbedBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  MessageFlags,
  Events
} = require('discord.js');
const {
  joinVoiceChannel,
  createAudioPlayer,
  createAudioResource,
  entersState,
  AudioPlayerStatus,
  VoiceConnectionStatus,
  StreamType,
  NoSubscriberBehavior
} = require('@discordjs/voice');
const { ensureYtDlp, resolve, streamAudio } = require('./src/ytdlp');

// ───────────── الإعدادات ─────────────
const TOKEN = process.env.DISCORD_TOKEN || 'MTU3OTE5MTc5MTA4MzU5Mzc5MQ.GksDFW.hGTyMOE4nspvGFj-tuShmye8eUfl4oeyzQ41Pw';
const CLIENT_ID = process.env.CLIENT_ID || '1579191791083593791';
const GUILD_ID = process.env.GUILD_ID || '';
const EMBED_COLOR = 0x5865f2;
const IDLE_LEAVE_MS = (Number(process.env.IDLE_LEAVE_MINUTES) || 3) * 60 * 1000;
const MAX_QUEUE = Number(process.env.MAX_QUEUE) || 200;

if (
  !TOKEN ||
  !CLIENT_ID ||
  TOKEN === 'حط_التوكن_الجديد_بعد_الريست_هنا' ||
  CLIENT_ID === 'حط_CLIENT_ID_هنا'
) {
  console.error('❌ لازم تحط DISCORD_TOKEN و CLIENT_ID في ملف .env أو متغيرات الاستضافة أو داخل index.js.');
  process.exit(1);
}

const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates]
});

// ───────────── الأوامر ─────────────
const commands = [
  new SlashCommandBuilder().setName('play').setDescription('تشغيل أغنية أو قائمة تشغيل (اسم أو رابط)')
    .addStringOption((o) => o.setName('query').setDescription('اسم الأغنية أو رابط يوتيوب/ساوند كلاود').setRequired(true)),
  new SlashCommandBuilder().setName('pause').setDescription('إيقاف مؤقت'),
  new SlashCommandBuilder().setName('resume').setDescription('متابعة التشغيل'),
  new SlashCommandBuilder().setName('skip').setDescription('تخطي الأغنية الحالية'),
  new SlashCommandBuilder().setName('stop').setDescription('إيقاف الموسيقى ومسح القائمة والخروج'),
  new SlashCommandBuilder().setName('queue').setDescription('عرض قائمة الانتظار')
    .addIntegerOption((o) => o.setName('page').setDescription('رقم الصفحة').setMinValue(1)),
  new SlashCommandBuilder().setName('nowplaying').setDescription('عرض الأغنية الحالية'),
  new SlashCommandBuilder().setName('volume').setDescription('تغيير مستوى الصوت')
    .addIntegerOption((o) => o.setName('level').setDescription('من 1 إلى 150').setMinValue(1).setMaxValue(150).setRequired(true)),
  new SlashCommandBuilder().setName('loop').setDescription('تكرار التشغيل')
    .addStringOption((o) => o.setName('mode').setDescription('نوع التكرار').setRequired(true)
      .addChoices(
        { name: 'إيقاف التكرار', value: 'off' },
        { name: 'تكرار الأغنية الحالية', value: 'track' },
        { name: 'تكرار القائمة كاملة', value: 'queue' }
      )),
  new SlashCommandBuilder().setName('shuffle').setDescription('خلط قائمة الانتظار'),
  new SlashCommandBuilder().setName('remove').setDescription('حذف أغنية من قائمة الانتظار')
    .addIntegerOption((o) => o.setName('position').setDescription('رقمها في القائمة').setMinValue(1).setRequired(true)),
  new SlashCommandBuilder().setName('clear').setDescription('مسح قائمة الانتظار (يكمل الأغنية الحالية)'),
  new SlashCommandBuilder().setName('join').setDescription('إدخال البوت لرومك الصوتي'),
  new SlashCommandBuilder().setName('leave').setDescription('خروج البوت من الروم الصوتي')
].map((c) => c.toJSON());

// ───────────── أدوات مساعدة ─────────────
function fmtTime(sec) {
  sec = Math.max(0, Math.floor(sec || 0));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  const mm = String(m).padStart(h ? 2 : 1, '0');
  const ss = String(s).padStart(2, '0');
  return h ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

const cut = (s, n) => (String(s).length > n ? `${String(s).slice(0, n - 1)}…` : String(s));
const esc = (s) => String(s).replace(/([\[\]()*_`~|>])/g, '\\$1');
const linkTitle = (t) => `[${esc(cut(t.title, 70))}](${t.url})`;

function simpleEmbed(text, color = EMBED_COLOR) {
  return new EmbedBuilder().setColor(color).setDescription(text);
}

const LOOP_LABEL = { off: 'متوقف', track: 'الأغنية', queue: 'القائمة' };

// ───────────── حالة السيرفرات ─────────────
const sessions = new Map(); // guildId -> session

function getSession(guildId) {
  return sessions.get(guildId) || null;
}

function createSession(interaction, voiceChannel) {
  const connection = joinVoiceChannel({
    channelId: voiceChannel.id,
    guildId: voiceChannel.guild.id,
    adapterCreator: voiceChannel.guild.voiceAdapterCreator,
    selfDeaf: true
  });

  const player = createAudioPlayer({
    behaviors: { noSubscriber: NoSubscriberBehavior.Pause }
  });
  connection.subscribe(player);

  const session = {
    guildId: voiceChannel.guild.id,
    voiceChannelId: voiceChannel.id,
    textChannel: interaction.channel,
    connection,
    player,
    queue: [],
    current: null,
    resource: null,
    source: null,
    loop: 'off',
    volume: 100,
    idleTimer: null,
    nowMessage: null,
    destroyed: false
  };

  player.on(AudioPlayerStatus.Idle, () => onTrackEnd(session));
  player.on('error', (err) => {
    console.error('[Player]', err.message);
    session.textChannel?.send({ embeds: [simpleEmbed(`⚠️ خطأ أثناء التشغيل: ${cut(err.message, 150)}`, 0xed4245)] }).catch(() => {});
  });

  connection.on(VoiceConnectionStatus.Disconnected, async () => {
    try {
      await Promise.race([
        entersState(connection, VoiceConnectionStatus.Signalling, 5000),
        entersState(connection, VoiceConnectionStatus.Connecting, 5000)
      ]);
    } catch {
      destroySession(session);
    }
  });
  connection.on('error', (e) => console.error('[Voice]', e.message));

  sessions.set(session.guildId, session);
  return session;
}

function destroySession(session) {
  if (!session || session.destroyed) return;
  session.destroyed = true;
  clearTimeout(session.idleTimer);
  session.queue = [];
  session.current = null;
  try { session.source?.kill(); } catch { /* */ }
  try { session.player.stop(true); } catch { /* */ }
  try { session.connection.destroy(); } catch { /* */ }
  disableNowButtons(session).catch(() => {});
  sessions.delete(session.guildId);
}

function scheduleIdleLeave(session) {
  clearTimeout(session.idleTimer);
  session.idleTimer = setTimeout(() => {
    if (session.destroyed) return;
    if (!session.current && session.queue.length === 0) {
      session.textChannel?.send({ embeds: [simpleEmbed('👋 خرجت من الروم الصوتي لعدم وجود نشاط.')] }).catch(() => {});
      destroySession(session);
    }
  }, IDLE_LEAVE_MS);
}

// ───────────── التشغيل ─────────────
function controlRows(session, disabled = false) {
  const paused = session?.player?.state?.status === AudioPlayerStatus.Paused;
  const loopStyle = session && session.loop !== 'off' ? ButtonStyle.Success : ButtonStyle.Secondary;
  return [
    new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId('music:toggle').setEmoji(paused ? '▶️' : '⏸️').setStyle(ButtonStyle.Primary).setDisabled(disabled),
      new ButtonBuilder().setCustomId('music:skip').setEmoji('⏭️').setStyle(ButtonStyle.Secondary).setDisabled(disabled),
      new ButtonBuilder().setCustomId('music:stop').setEmoji('⏹️').setStyle(ButtonStyle.Danger).setDisabled(disabled),
      new ButtonBuilder().setCustomId('music:loop').setEmoji('🔁').setStyle(loopStyle).setDisabled(disabled),
      new ButtonBuilder().setCustomId('music:shuffle').setEmoji('🔀').setStyle(ButtonStyle.Secondary).setDisabled(disabled)
    )
  ];
}

function nowPlayingEmbed(session) {
  const t = session.current;
  const elapsed = (session.resource?.playbackDuration || 0) / 1000;
  const emb = new EmbedBuilder()
    .setColor(EMBED_COLOR)
    .setAuthor({ name: 'يتم التشغيل الآن 🎶' })
    .setDescription(`**${linkTitle(t)}**`)
    .addFields(
      { name: 'المدة', value: t.duration ? `${fmtTime(elapsed)} / ${fmtTime(t.duration)}` : 'بث مباشر / غير معروفة', inline: true },
      { name: 'الصوت', value: `${session.volume}%`, inline: true },
      { name: 'التكرار', value: LOOP_LABEL[session.loop], inline: true },
      { name: 'بطلب', value: t.requestedBy ? `<@${t.requestedBy}>` : '—', inline: true },
      { name: 'بالانتظار', value: `${session.queue.length}`, inline: true }
    );
  if (t.author) emb.setFooter({ text: cut(t.author, 60) });
  if (t.thumbnail) emb.setThumbnail(t.thumbnail);
  return emb;
}

async function disableNowButtons(session) {
  if (!session.nowMessage) return;
  await session.nowMessage.edit({ components: controlRows(session, true) }).catch(() => {});
  session.nowMessage = null;
}

async function refreshNowMessage(session) {
  if (!session.nowMessage || !session.current) return;
  await session.nowMessage
    .edit({ embeds: [nowPlayingEmbed(session)], components: controlRows(session) })
    .catch(() => {});
}

async function playNext(session) {
  if (session.destroyed) return;
  clearTimeout(session.idleTimer);

  const next = session.queue.shift();
  if (!next) {
    session.current = null;
    session.resource = null;
    await disableNowButtons(session);
    scheduleIdleLeave(session);
    return;
  }

  session.current = next;
  try { session.source?.kill(); } catch { /* */ }

  const src = streamAudio(next.url);
  session.source = src;

  const resource = createAudioResource(src.stream, {
    inputType: StreamType.Arbitrary,
    inlineVolume: true
  });
  resource.volume?.setVolume(session.volume / 100);
  session.resource = resource;

  src.stream.once('error', () => {});
  src.stream.once('close', () => {
    if (session.source !== src) return;
    const started = (resource.playbackDuration || 0) > 0;
    const err = src.errors();
    if (!started && err && session.current === next && !session.destroyed) {
      session.textChannel?.send({
        embeds: [simpleEmbed(`❌ تعذر تشغيل **${esc(cut(next.title, 60))}**\n\`${cut(err, 220)}\``, 0xed4245)]
      }).catch(() => {});
      session.skipFailed = true;
      session.player.stop(true);
    }
  });

  session.player.play(resource);

  await disableNowButtons(session);
  session.nowMessage = await session.textChannel
    ?.send({ embeds: [nowPlayingEmbed(session)], components: controlRows(session) })
    .catch(() => null);
}

function onTrackEnd(session) {
  if (session.destroyed) return;
  const finished = session.current;
  const failed = session.skipFailed;
  session.skipFailed = false;

  if (finished && !failed && !session.manualSkip) {
    if (session.loop === 'track') session.queue.unshift(finished);
    else if (session.loop === 'queue') session.queue.push(finished);
  } else if (finished && session.manualSkip && session.loop === 'queue') {
    session.queue.push(finished);
  }
  session.manualSkip = false;
  playNext(session);
}

// ───────────── فحوصات الصوت ─────────────
function userVoiceChannel(interaction) {
  return interaction.member?.voice?.channel || null;
}

async function requireSameChannel(interaction, session) {
  const vc = userVoiceChannel(interaction);
  if (!vc) {
    await interaction.reply({ embeds: [simpleEmbed('❌ لازم تكون داخل روم صوتي.', 0xed4245)], flags: MessageFlags.Ephemeral });
    return false;
  }
  if (session && vc.id !== session.voiceChannelId) {
    await interaction.reply({ embeds: [simpleEmbed('❌ لازم تكون في نفس الروم الصوتي مع البوت.', 0xed4245)], flags: MessageFlags.Ephemeral });
    return false;
  }
  return true;
}

async function requireSession(interaction) {
  const session = getSession(interaction.guildId);
  if (!session) {
    await interaction.reply({ embeds: [simpleEmbed('❌ ما فيه شي يشتغل حالياً.', 0xed4245)], flags: MessageFlags.Ephemeral });
    return null;
  }
  if (!(await requireSameChannel(interaction, session))) return null;
  return session;
}

// ───────────── منطق الأوامر ─────────────
const actions = {
  async togglePause(session) {
    const status = session.player.state.status;
    if (status === AudioPlayerStatus.Paused) { session.player.unpause(); return 'resumed'; }
    if (status === AudioPlayerStatus.Playing || status === AudioPlayerStatus.Buffering) { session.player.pause(); return 'paused'; }
    return 'none';
  },
  skip(session) {
    if (!session.current) return false;
    session.manualSkip = true;
    session.player.stop(true);
    return true;
  },
  stop(session) { destroySession(session); },
  cycleLoop(session) {
    const order = ['off', 'track', 'queue'];
    session.loop = order[(order.indexOf(session.loop) + 1) % order.length];
    return session.loop;
  },
  shuffle(session) {
    const q = session.queue;
    for (let i = q.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [q[i], q[j]] = [q[j], q[i]];
    }
  }
};

async function handleCommand(interaction) {
  const name = interaction.commandName;

  if (name === 'play') {
    const vc = userVoiceChannel(interaction);
    if (!vc) return interaction.reply({ embeds: [simpleEmbed('❌ ادخل روم صوتي أول.', 0xed4245)], flags: MessageFlags.Ephemeral });

    const me = interaction.guild.members.me;
    const perms = vc.permissionsFor(me);
    if (!perms?.has(['Connect', 'Speak'])) {
      return interaction.reply({ embeds: [simpleEmbed('❌ ما عندي صلاحية **Connect** و **Speak** في هذا الروم.', 0xed4245)], flags: MessageFlags.Ephemeral });
    }

    let session = getSession(interaction.guildId);
    if (session && session.voiceChannelId !== vc.id) {
      return interaction.reply({ embeds: [simpleEmbed('❌ البوت شغال في روم صوتي ثاني.', 0xed4245)], flags: MessageFlags.Ephemeral });
    }

    await interaction.deferReply();
    const query = interaction.options.getString('query', true);

    let result;
    try {
      result = await resolve(query, interaction.user.id);
    } catch (e) {
      return interaction.editReply({ embeds: [simpleEmbed(`❌ ما قدرت أجيب الأغنية.\n\`${cut(e.message, 250)}\``, 0xed4245)] });
    }

    session = getSession(interaction.guildId) || session;
    if (session && session.voiceChannelId !== vc.id) {
      return interaction.editReply({ embeds: [simpleEmbed('❌ البوت شغال في روم صوتي ثاني.', 0xed4245)] });
    }
    if (!session) {
      session = createSession(interaction, vc);
      try {
        await entersState(session.connection, VoiceConnectionStatus.Ready, 20000);
      } catch {
        destroySession(session);
        return interaction.editReply({ embeds: [simpleEmbed('❌ ما قدرت أتصل بالروم الصوتي.', 0xed4245)] });
      }
    }
    session.textChannel = interaction.channel;

    const room = MAX_QUEUE - session.queue.length;
    const tracks = result.tracks.slice(0, Math.max(0, room));
    if (!tracks.length) {
      return interaction.editReply({ embeds: [simpleEmbed('❌ القائمة ممتلئة.', 0xed4245)] });
    }
    session.queue.push(...tracks);

    const startNow = !session.current;
    if (result.playlistTitle) {
      await interaction.editReply({ embeds: [simpleEmbed(`📃 تمت إضافة **${tracks.length}** أغنية من **${esc(cut(result.playlistTitle, 70))}**`)] });
    } else {
      const pos = startNow ? 0 : session.queue.length;
      await interaction.editReply({
        embeds: [simpleEmbed(startNow ? `🔎 تم العثور على ${linkTitle(tracks[0])}` : `➕ أضفت ${linkTitle(tracks[0])} (رقم **${pos}** في القائمة)`)]
      });
    }
    if (startNow) await playNext(session);
    else refreshNowMessage(session);
    return;
  }

  if (name === 'join') {
    const vc = userVoiceChannel(interaction);
    if (!vc) return interaction.reply({ embeds: [simpleEmbed('❌ ادخل روم صوتي أول.', 0xed4245)], flags: MessageFlags.Ephemeral });
    if (getSession(interaction.guildId)) return interaction.reply({ embeds: [simpleEmbed('✅ أنا موجود بالفعل.')], flags: MessageFlags.Ephemeral });
    const session = createSession(interaction, vc);
    try {
      await entersState(session.connection, VoiceConnectionStatus.Ready, 20000);
    } catch {
      destroySession(session);
      return interaction.reply({ embeds: [simpleEmbed('❌ ما قدرت أتصل بالروم الصوتي.', 0xed4245)], flags: MessageFlags.Ephemeral });
    }
    scheduleIdleLeave(session);
    return interaction.reply({ embeds: [simpleEmbed(`✅ دخلت <#${vc.id}>`)] });
  }

  const session = await requireSession(interaction);
  if (!session) return;

  switch (name) {
    case 'pause': {
      if (session.player.state.status === AudioPlayerStatus.Paused) return interaction.reply({ embeds: [simpleEmbed('⏸️ متوقف مؤقتاً أصلاً.')], flags: MessageFlags.Ephemeral });
      await actions.togglePause(session);
      refreshNowMessage(session);
      return interaction.reply({ embeds: [simpleEmbed('⏸️ تم الإيقاف المؤقت.')] });
    }
    case 'resume': {
      if (session.player.state.status !== AudioPlayerStatus.Paused) return interaction.reply({ embeds: [simpleEmbed('▶️ التشغيل شغال أصلاً.')], flags: MessageFlags.Ephemeral });
      await actions.togglePause(session);
      refreshNowMessage(session);
      return interaction.reply({ embeds: [simpleEmbed('▶️ تمت المتابعة.')] });
    }
    case 'skip': {
      if (!actions.skip(session)) return interaction.reply({ embeds: [simpleEmbed('❌ ما فيه أغنية حالياً.', 0xed4245)], flags: MessageFlags.Ephemeral });
      return interaction.reply({ embeds: [simpleEmbed('⏭️ تم التخطي.')] });
    }
    case 'stop': {
      actions.stop(session);
      return interaction.reply({ embeds: [simpleEmbed('⏹️ تم الإيقاف وخرجت من الروم.')] });
    }
    case 'queue': {
      const perPage = 10;
      const pages = Math.max(1, Math.ceil(session.queue.length / perPage));
      const page = Math.min(interaction.options.getInteger('page') || 1, pages);
      const start = (page - 1) * perPage;
      const lines = session.queue.slice(start, start + perPage)
        .map((t, i) => `**${start + i + 1}.** ${linkTitle(t)} \`${t.duration ? fmtTime(t.duration) : 'live'}\``);
      const total = session.queue.reduce((s, t) => s + (t.duration || 0), 0);
      const emb = new EmbedBuilder().setColor(EMBED_COLOR).setTitle('📃 قائمة الانتظار')
        .setDescription(
          (session.current ? `**الآن:** ${linkTitle(session.current)}\n\n` : '') +
          (lines.length ? lines.join('\n') : 'القائمة فاضية.')
        )
        .setFooter({ text: `صفحة ${page}/${pages} • ${session.queue.length} أغنية • ${fmtTime(total)}` });
      return interaction.reply({ embeds: [emb] });
    }
    case 'nowplaying': {
      if (!session.current) return interaction.reply({ embeds: [simpleEmbed('❌ ما فيه أغنية حالياً.', 0xed4245)], flags: MessageFlags.Ephemeral });
      return interaction.reply({ embeds: [nowPlayingEmbed(session)] });
    }
    case 'volume': {
      const level = interaction.options.getInteger('level', true);
      session.volume = level;
      session.resource?.volume?.setVolume(level / 100);
      refreshNowMessage(session);
      return interaction.reply({ embeds: [simpleEmbed(`🔊 الصوت الآن **${level}%**`)] });
    }
    case 'loop': {
      session.loop = interaction.options.getString('mode', true);
      refreshNowMessage(session);
      return interaction.reply({ embeds: [simpleEmbed(`🔁 التكرار: **${LOOP_LABEL[session.loop]}**`)] });
    }
    case 'shuffle': {
      if (session.queue.length < 2) return interaction.reply({ embeds: [simpleEmbed('❌ القائمة قصيرة للخلط.', 0xed4245)], flags: MessageFlags.Ephemeral });
      actions.shuffle(session);
      return interaction.reply({ embeds: [simpleEmbed('🔀 تم خلط القائمة.')] });
    }
    case 'remove': {
      const pos = interaction.options.getInteger('position', true);
      if (pos > session.queue.length) return interaction.reply({ embeds: [simpleEmbed('❌ رقم غير موجود في القائمة.', 0xed4245)], flags: MessageFlags.Ephemeral });
      const [removed] = session.queue.splice(pos - 1, 1);
      return interaction.reply({ embeds: [simpleEmbed(`🗑️ حذفت ${linkTitle(removed)}`)] });
    }
    case 'clear': {
      const n = session.queue.length;
      session.queue = [];
      refreshNowMessage(session);
      return interaction.reply({ embeds: [simpleEmbed(`🧹 تم مسح **${n}** أغنية من القائمة.`)] });
    }
    case 'leave': {
      destroySession(session);
      return interaction.reply({ embeds: [simpleEmbed('👋 خرجت من الروم.')] });
    }
    default:
      return null;
  }
}

async function handleButton(interaction) {
  const session = getSession(interaction.guildId);
  if (!session) {
    return interaction.reply({ embeds: [simpleEmbed('❌ انتهت الجلسة.', 0xed4245)], flags: MessageFlags.Ephemeral });
  }
  if (!(await requireSameChannel(interaction, session))) return;

  const action = interaction.customId.split(':')[1];
  switch (action) {
    case 'toggle':
      await actions.togglePause(session);
      break;
    case 'skip':
      actions.skip(session);
      return interaction.deferUpdate().catch(() => {});
    case 'stop':
      actions.stop(session);
      return interaction.reply({ embeds: [simpleEmbed(`⏹️ <@${interaction.user.id}> أوقف الموسيقى.`)] });
    case 'loop':
      actions.cycleLoop(session);
      break;
    case 'shuffle':
      actions.shuffle(session);
      break;
    default:
      return null;
  }
  if (session.current && !session.destroyed) {
    return interaction.update({ embeds: [nowPlayingEmbed(session)], components: controlRows(session) }).catch(() => {});
  }
  return interaction.deferUpdate().catch(() => {});
}

// ───────────── الأحداث ─────────────
client.on(Events.InteractionCreate, async (interaction) => {
  try {
    if (!interaction.inGuild()) return;
    if (interaction.isChatInputCommand()) await handleCommand(interaction);
    else if (interaction.isButton() && interaction.customId.startsWith('music:')) await handleButton(interaction);
  } catch (e) {
    console.error('[Interaction]', e);
    const payload = { embeds: [simpleEmbed('❌ صار خطأ غير متوقع.', 0xed4245)], flags: MessageFlags.Ephemeral };
    if (interaction.deferred || interaction.replied) interaction.followUp(payload).catch(() => {});
    else interaction.reply(payload).catch(() => {});
  }
});

client.on(Events.VoiceStateUpdate, (oldState, newState) => {
  const session = getSession(oldState.guild.id);
  if (!session) return;

  if (oldState.id === client.user.id && !newState.channelId) {
    destroySession(session);
    return;
  }

  const channel = oldState.guild.channels.cache.get(session.voiceChannelId);
  if (!channel) return;
  const humans = channel.members.filter((m) => !m.user.bot).size;
  if (humans === 0) {
    clearTimeout(session.idleTimer);
    session.idleTimer = setTimeout(() => {
      const ch = oldState.guild.channels.cache.get(session.voiceChannelId);
      if (ch && ch.members.filter((m) => !m.user.bot).size === 0) {
        session.textChannel?.send({ embeds: [simpleEmbed('👋 خرجت لأن الروم الصوتي فاضي.')] }).catch(() => {});
        destroySession(session);
      }
    }, 60 * 1000);
  } else if (!session.current && session.queue.length === 0) {
    scheduleIdleLeave(session);
  }
});

client.once(Events.ClientReady, async (c) => {
  try {
    const rest = new REST({ version: '10' }).setToken(TOKEN);
    if (GUILD_ID) {
      await rest.put(Routes.applicationGuildCommands(CLIENT_ID, GUILD_ID), { body: commands });
      console.log(`✅ سجلت ${commands.length} أمر على السيرفر ${GUILD_ID}`);
    } else {
      await rest.put(Routes.applicationCommands(CLIENT_ID), { body: commands });
      console.log(`✅ سجلت ${commands.length} أمر عامة (قد تتأخر دقائق)`);
    }
  } catch (e) {
    console.error('❌ فشل تسجيل الأوامر:', e.message);
  }
  console.log(`🎵 البوت شغال: ${c.user.tag}`);
});

process.on('unhandledRejection', (e) => console.error('[unhandledRejection]', e));
process.on('uncaughtException', (e) => console.error('[uncaughtException]', e));

function shutdown() {
  for (const s of sessions.values()) destroySession(s);
  client.destroy();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

(async () => {
  try {
    await ensureYtDlp();
  } catch (e) {
    console.error('❌', e.message);
    console.error('البوت راح يشتغل لكن التشغيل ما راح ينجح قبل ما يشتغل yt-dlp. شوف الـ README.');
  }
  try {
    await client.login(TOKEN);
  } catch (e) {
    console.error('❌ فشل تسجيل الدخول:', e.message);
    console.error('تأكد إن DISCORD_TOKEN صحيح وما فيه مسافات.');
    process.exit(1);
  }
})();
