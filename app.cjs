// Startup entry for hosting panels that load a CommonJS application file.
process.env.API_BASE_PATH ??= '/farmland/api';
import('./dist/server.js').catch((error) => {
  console.error('FarmLand API startup failed:', error);
  process.exitCode = 1;
});
