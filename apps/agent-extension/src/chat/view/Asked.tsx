// A question the agent asked, in the conversation (rows.ts `question`): the question in the agent's voice, then the person's
// answer as their own words. While it is open the composer holds it on its card (Suspension.tsx), so it is drawn here only
// once answered, with the question it answered.
import {MessageCircleQuestion} from 'lucide-react';
import type {ToolStep} from '../rows.ts';
import {t} from '../../strings/t.ts';
import {askedOf, isOpenQuestion} from './asked.ts';

export function Asked({step}: {step: ToolStep}) {
  const pairs = askedOf(step);
  if (!pairs.length || isOpenQuestion(step)) return null;
  return (
    <section className="chat-asked" aria-label={t('Question')}>
      {pairs.map((pair, index) => (
        <div key={index} className="chat-asked__pair">
          <p className="chat-asked__question">
            <MessageCircleQuestion size={14} strokeWidth={1.75} aria-hidden />
            <span>{pair.question}</span>
          </p>
          {pair.answer ? (
            <p className="chat-asked__answer">{pair.answer}</p>
          ) : (
            <p className="chat-asked__status">{step.result?.isError ? t('Not answered') : t('Skipped')}</p>
          )}
        </div>
      ))}
    </section>
  );
}
