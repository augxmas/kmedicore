// Manual fallback for Windows when the Ubuntu host cannot reach Let's Encrypt.
// Only the two ACME endpoints are reachable through this temporary SSH forward.
const http = require('node:http');
const net = require('node:net');
const { spawn } = require('node:child_process');

const mode = process.argv[2] || '--dry-run';
if (!['--dry-run', '--renew'].includes(mode)) {
  throw Error('Usage: node homepage/mods-renew.cjs [--dry-run|--renew]');
}
const endpoints = new Set([
  'acme-v02.api.letsencrypt.org:443',
  'acme-staging-v02.api.letsencrypt.org:443'
]);
const proxy = http.createServer((req, res) => res.writeHead(403).end());
proxy.on('connect', (req, socket, head) => {
  if (!endpoints.has(req.url)) return socket.destroy();
  const upstream = net.connect(443, req.url.split(':')[0], () => {
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head.length) upstream.write(head);
    socket.pipe(upstream).pipe(socket);
  });
  upstream.on('error', () => socket.destroy());
  socket.on('error', () => upstream.destroy());
});

proxy.listen(0, '127.0.0.1', () => {
  const key = process.env.KMEDICORE_SSH_KEY || 'C:/proj/minwon-poc-20261013.pem';
  const command = 'sudo -n env HTTPS_PROXY=http://127.0.0.1:18746 ' +
    'certbot renew --cert-name mods.kmedicore.kr' + (mode === '--dry-run' ? ' --dry-run' : '');
  const child = spawn('ssh.exe', [
    '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
    '-o', 'ExitOnForwardFailure=yes', '-o', 'ServerAliveInterval=30',
    '-R', '127.0.0.1:18746:127.0.0.1:' + proxy.address().port,
    '-i', key, 'ubuntu@133.186.218.233', command
  ], { stdio: 'inherit', windowsHide: true });
  child.on('exit', code => process.exit(code ?? 1));
});
