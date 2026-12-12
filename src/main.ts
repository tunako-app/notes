import 'reflect-metadata';
import { bootstrap } from '@tunako/nest';
import { AppModule } from './app.module';
import { Collab } from './collab';

// The live-edit WebSocket (`/collab`) shares the HTTP port: it takes the upgrade requests Nest ignores.
bootstrap(AppModule).then((app) => app.get(Collab).attach(app.getHttpServer()));
