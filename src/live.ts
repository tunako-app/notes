import { Injectable } from '@nestjs/common';

/**
 * What the HTTP side needs to know about live-editing sessions without depending on the WebSocket server:
 * who is editing a page, and a way to hand a replacement text to the open session. `Collab` fills it in.
 */
@Injectable()
export class LiveSessions {
  private readonly editors = new Map<string, Set<string>>();
  private applier?: (pageId: string, markdown: string, userId: string) => Promise<boolean>;

  setApplier(fn: (pageId: string, markdown: string, userId: string) => Promise<boolean>): void {
    this.applier = fn;
  }

  join(pageId: string, userId: string): void {
    const set = this.editors.get(pageId) ?? new Set<string>();
    set.add(userId);
    this.editors.set(pageId, set);
  }

  /** One connection of the user left; they stay in the list while another of theirs is open. */
  leave(pageId: string, userId: string, stillConnected: boolean): void {
    if (stillConnected) return;
    const set = this.editors.get(pageId);
    set?.delete(userId);
    if (set?.size === 0) this.editors.delete(pageId);
  }

  active(pageId: string): boolean {
    return this.editors.has(pageId);
  }

  editorIds(pageId: string): string[] {
    return [...(this.editors.get(pageId) ?? [])];
  }

  /** Applies a replacement as one Yjs transaction when somebody is editing. False: nobody is. */
  async apply(pageId: string, markdown: string, userId: string): Promise<boolean> {
    return this.active(pageId) && this.applier ? this.applier(pageId, markdown, userId) : false;
  }
}
