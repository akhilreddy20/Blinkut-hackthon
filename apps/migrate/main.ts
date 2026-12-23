import { log } from '../../libs/common/logger';
import { migrate } from './migrate';

migrate().catch((err) => {
  log.fatal({ err }, 'migration failed');
  process.exit(1);
});
