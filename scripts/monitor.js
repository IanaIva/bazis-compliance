// npm run monitor [-- --fast] — разовая проверка изменений (то же, что сервер делает раз в сутки)
import { runMonitor } from '../server/monitor.js';
const r = await runMonitor({ sources: !process.argv.includes('--fast'), log: console.log });
console.log(JSON.stringify(r, null, 1));
process.exit(0);
