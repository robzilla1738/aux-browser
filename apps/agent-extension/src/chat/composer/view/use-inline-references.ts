/* See THIRD_PARTY.md for applicable source credits. */
import {useEffect, useRef, useState} from 'react';
import type {Chat} from '../../session/store.ts';
import type {Attachment} from '../../messages.ts';
import {isInlineReference, pastedAttachments, removedReferences, tokenOf, unwrittenReferences, writtenIds, writtenIn} from '../pills.ts';
import type {Token} from '../rich/query.ts';

/** Both composers share the same detach/undo semantics, including when a reference occurs twice. */
export function referenceEdits() {
  const removed = new Map<string, Attachment>();
  return {
    removed,
    edited(before: string, next: string, present: readonly Attachment[], attach: (item: Attachment) => void, detach: (id: string) => void) {
      if (!present.length && !removed.size) return;
      for (const id of removedReferences(before, next, present)) {
        removed.set(id, present.find(attachment => attachment.id === id)!);
        detach(id);
      }
      const back = [...removed.values()].filter(attachment => !present.some(each => each.id === attachment.id));
      const returned = writtenIds(next, back);
      for (const attachment of back) if (returned.has(attachment.id)) attach(attachment);
    },
  };
}

export function useInlineReferences(chat: Pick<Chat, 'composer' | 'attach' | 'detach' | 'typed'>, text: string, attachments: readonly Attachment[]) {
  // References whose pills this field took out, by id: a paste or an undo puts them back as they were.
  const [references] = useState(referenceEdits);
  const written = useRef(new Set<string>());
  useEffect(() => {
    for (const id of written.current) if (!attachments.some(attachment => attachment.id === id)) written.current.delete(id);
    // Each is written once: one whose pill was taken out is detached, so it is not written again.
    const unwritten = unwrittenReferences(text, attachments).filter(attachment => !written.current.has(attachment.id));
    if (!unwritten.length) return;
    for (const attachment of unwritten) written.current.add(attachment.id);
    chat.typed(writtenIn(text, text.length, unwritten.flatMap(attachment => tokenOf(attachment) ?? [])).text);
  }, [chat, text, attachments]);

  return {
    /** Before the field's text becomes `next`: references whose pills went are detached; ones that came back, attached. */
    edited(next: string) {
      const {input, attachments: present} = chat.composer.get();
      references.edited(input.text, next, present, chat.attach, chat.detach);
    },
    /** What copied pills put on the clipboard: the references they stand for. */
    copied(tokens: readonly Token[]): string | undefined {
      const ids = new Set(tokens.map(token => token.id));
      const carried = chat.composer.get().attachments.filter(attachment => ids.has(attachment.id) && isInlineReference(attachment));
      return carried.length ? JSON.stringify(carried) : undefined;
    },
    /** A paste's references, attached, as the tokens to write. */
    pasted(payload: string): Token[] {
      const present = chat.composer.get().attachments;
      return pastedAttachments(payload, id => present.find(each => each.id === id) ?? references.removed.get(id)).flatMap(attachment => {
        if (!present.some(each => each.id === attachment.id)) void chat.attach(attachment);
        return tokenOf(attachment) ?? [];
      });
    },
  };
}
