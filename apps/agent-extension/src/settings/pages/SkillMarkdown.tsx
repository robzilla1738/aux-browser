// A skill's or memory file as Markdown, with the chat's renderer and only its Markdown stylesheet
// (not the full chat stylesheet). Direct import avoids a second lazy hop once this chunk loads.
import '../../chat/view/markdown.css';
import './skill-markdown.css';
import MarkdownRenderer from '../../chat/view/MarkdownRenderer.tsx';

export default function SkillMarkdown({text}: {text: string}) {
  return <MarkdownRenderer text={text} isStreaming={false} isDocument />;
}
