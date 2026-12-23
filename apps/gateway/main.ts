import 'reflect-metadata';
import { envInt } from '../../libs/common/config';
import { listen } from '../../libs/common/http';
import { log } from '../../libs/common/logger';
import { createGateway } from './app';

createGateway()
  .then((app) => listen(app, envInt('PORT', 3000)))
  .catch((err) => {
    log.fatal({ err }, 'failed to start');
    process.exit(1);
  });
