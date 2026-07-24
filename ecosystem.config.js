module.exports = {
  apps: [{
    name: 'app',
    script: 'server.js',
    instances: 1,
    exec_mode: 'fork',
    kill_timeout: 3000,
    listen_timeout: 5000,
  }],
};
