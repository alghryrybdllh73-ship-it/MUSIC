const { execFile, spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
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
const { getGuildConfig } = require('./store');
const { buildNowPlayingEmbed, buildControls, buildQueueEmbed } = require('./ui');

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
      playNext(guildId).catch((err) => {
        console.error(`[${guildId}] playNext idle error:`, err.message);
      });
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
        } catch (parseErr) {
          return reject(parseErr);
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
  const args = [
    '-f',
    'bestaudio[acodec=opus]/bestaudio[ext=webm]/bestaudio/best',
    '-o',
    '-',
    '--quiet',
    '--no-part',
    '--no-playlist',
    source
  ];

  const proc = spawn(YTDLP_PATH, args, {
    stdio: ['ignore', 'pipe', 'pipe']
  });

  state.activeProc = proc;

  state.streamTimer = setTimeout(() => {
    killActiveProc(state);
  }, 20 * 60 * 1000);

  proc.stderr.on('data', (chunk) => {
    const msg = chunk.toString().trim();
    if (msg) console.error('[yt-dlp stream]', msg);
  });

  proc.on('close', () => {
    if (state.activeProc === proc) {
      state.activeProc = null;
    }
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
        embeds: [
          buildNowPlayingEmbed(next, state, config, false),
          buildQueueEmbed(state, config)
        ],
        components: buildControls(false, config.filter)
      })
      .catch(() => {});
  }
}

async function enqueueAndPlay(message, query) {
  const voiceChannel = message.member?.voice?.channel;
  if (!voiceChannel) {
    return message.reply('⚠️ ادخل روم صوتي أولاً.');
  }

  const state = getQueue(message.guild.id);
  state.textChannel = message.channel;

  const statusMsg = await message.reply(`🔎 جاري البحث عن: **${query}**...`);
  const track = await searchTrack(query, message.author.tag);

  await ensureVoice(message.guild, voiceChannel, state);

  const position = state.tracks.length + (state.current ? 1 : 0) + 1;
  state.tracks.push(track);

  await statusMsg
    .edit({
      content: `✅ **Added to queue** • Position: \`#${position}\` — **${track.title}**`
    })
    .catch(() => {});

  if (!state.playing) {
    await playNext(message.guild.id);
  }
}

function togglePause(guildId) {
  const state = getQueue(guildId);
  if (!state.current) return { ok: false, reason: 'empty' };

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

module.exports = {
  getQueue,
  enqueueAndPlay,
  togglePause,
  clearGuildQueue,
  playNext
};
