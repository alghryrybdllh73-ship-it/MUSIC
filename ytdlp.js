const { spawn } = require('child_process');

async function ensureYtDlp() {
  return new Promise((resolvePromise, rejectPromise) => {
    const p = spawn('yt-dlp', ['--version'], { stdio: 'ignore' });
    p.on('error', () => rejectPromise(new Error('yt-dlp غير مثبت أو غير مضاف إلى PATH.')));
    p.on('close', (code) => {
      if (code === 0) resolvePromise();
      else rejectPromise(new Error(`yt-dlp خرج بالكود ${code}`));
    });
  });
}

async function resolve(query, requestedBy) {
  const isUrl = /^https?:\/\//i.test(query.trim());
  const target = isUrl ? query.trim() : `ytsearch1:${query.trim()}`;

  return new Promise((resolvePromise, rejectPromise) => {
    const args = ['--dump-single-json', '--no-warnings', '--flat-playlist', target];
    const p = spawn('yt-dlp', args);
    let out = '';
    let err = '';

    p.stdout.on('data', (d) => (out += d.toString()));
    p.stderr.on('data', (d) => (err += d.toString()));

    p.on('close', (code) => {
      if (code !== 0) {
        return rejectPromise(new Error(err.trim() || `فشل البحث (code ${code})`));
      }
      try {
        const data = JSON.parse(out);
        if (Array.isArray(data.entries) && data.entries.length) {
          const tracks = data.entries
            .filter((e) => e && (e.webpage_url || e.url))
            .map((e) => ({
              title: e.title || 'بدون عنوان',
              url: e.webpage_url || e.url,
              duration: e.duration || 0,
              author: e.uploader || e.channel || '',
              thumbnail: e.thumbnails?.[0]?.url || null,
              requestedBy
            }));
          return resolvePromise({
            playlistTitle: data._type === 'playlist' ? data.title : null,
            tracks
          });
        }
        const track = {
          title: data.title || 'بدون عنوان',
          url: data.webpage_url || data.original_url || query,
          duration: data.duration || 0,
          author: data.uploader || data.channel || '',
          thumbnail: data.thumbnail || null,
          requestedBy
        };
        resolvePromise({ playlistTitle: null, tracks: [track] });
      } catch (parseErr) {
        rejectPromise(parseErr);
      }
    });
  });
}

function streamAudio(url) {
  const args = ['-f', 'bestaudio/best', '-o', '-', '--no-warnings', '--quiet', url];
  const proc = spawn('yt-dlp', args, { stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  proc.stderr.on('data', (d) => (stderr += d.toString()));

  return {
    stream: proc.stdout,
    kill: () => {
      try { proc.kill('SIGKILL'); } catch {}
    },
    errors: () => stderr.trim() || null
  };
}

module.exports = { ensureYtDlp, resolve, streamAudio };
