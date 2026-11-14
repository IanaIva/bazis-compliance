// npm run train — обучение классификатора применимости и отчёт о качестве
import { train } from '../server/classifier.js';
const r = await train();
console.log(JSON.stringify({ threshold: r.threshold, auc: +r.cv.auc.toFixed(4), cv_at_threshold: r.cv.atThr, cv_at_0_5: r.cv.at05, train_fit: r.fit }, null, 1));
process.exit(0);
