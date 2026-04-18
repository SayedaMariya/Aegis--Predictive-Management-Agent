const { spawn } = require('child_process');

// Start the server
const server = spawn('node', ['server.js'], {
  stdio: 'inherit',
  cwd: __dirname
});

// Wait 3 seconds then start the agent
setTimeout(() => {
  const agent = spawn('node', ['agent.js'], {
    stdio: 'inherit',
    cwd: __dirname
  });

  agent.on('close', (code) => {
    console.log(`Agent exited with code ${code}`);
  });
}, 3000);

server.on('close', (code) => {
  console.log(`Server exited with code ${code}`);
  process.exit(code);
});