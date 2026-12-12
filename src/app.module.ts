import { join } from 'node:path';
import { Module } from '@nestjs/common';
import { TunakoModule } from '@tunako/nest';
import { NotesCards } from './cards';
import { NotesModule } from './notes.module';

@Module({
  imports: [
    TunakoModule.forRoot({
      app: 'notes',
      migrationsDir: join(__dirname, '..', 'migrations'),
      cards: NotesCards,
    }),
    NotesModule.register(),
  ],
})
export class AppModule {}
