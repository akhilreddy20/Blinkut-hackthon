import 'reflect-metadata';
import { envInt } from '../../libs/common/config';
import { listen } from '../../libs/common/http';
import { log } from '../../libs/common/logger';
import { createPaymentMock } from './app';

createPaymentMock()
  .then((app) => listen(app, envInt('PORT', 3004)))
  .catch((err) => {
    log.fatal({ err }, 'failed to start');
    process.exit(1);
  });
