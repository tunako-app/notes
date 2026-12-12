import { type DynamicModule, Module } from '@nestjs/common';
import { Actions } from './actions';
import { Collab } from './collab';
import { Comments } from './comments';
import { NOTES_CONFIG, type NotesConfig, notesConfigFromEnv } from './config';
import { Content } from './content';
import { NotesController } from './controller';
import { Exports } from './exports';
import { Lifecycle } from './lifecycle';
import { LiveSessions } from './live';
import { Maintenance } from './maintenance';
import { Pages } from './pages';
import { Peers } from './peers';
import { Rights } from './rights';
import { SettingsStore } from './settings';
import { Spaces } from './spaces';
import { Templates } from './templates';

@Module({})
// biome-ignore lint/complexity/noStaticOnlyClass: Nest's dynamic-module convention (`register`)
export class NotesModule {
  /** `overrides` is for tests (no background timers, a short snapshot window). */
  static register(overrides: Partial<NotesConfig> = {}): DynamicModule {
    return {
      module: NotesModule,
      controllers: [NotesController],
      providers: [
        { provide: NOTES_CONFIG, useValue: { ...notesConfigFromEnv(), ...overrides } },
        LiveSessions,
        Peers,
        Rights,
        SettingsStore,
        Templates,
        Spaces,
        Content,
        Pages,
        Comments,
        Actions,
        Exports,
        Lifecycle,
        Collab,
        Maintenance,
      ],
      exports: [Spaces, Pages, Content, Lifecycle, Collab, Maintenance, Exports, LiveSessions, NOTES_CONFIG],
    };
  }
}
