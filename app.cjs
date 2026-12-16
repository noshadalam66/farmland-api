// Startup entry for hosting panels that load a CommonJS application file.
import('./dist/server.js').catch((error) => {
  console.error('FarmLand API startup failed:', error);
  process.exitCode = 1;
});
