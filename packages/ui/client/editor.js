import { EditorView, basicSetup } from 'codemirror';
import { yaml } from '@codemirror/lang-yaml';
import { HighlightStyle, StreamLanguage, syntaxHighlighting } from '@codemirror/language';
import { tags } from '@lezer/highlight';

const highlight = HighlightStyle.define([
  { tag: [tags.propertyName, tags.definition(tags.propertyName)], class: 'tok-key' },
  { tag: [tags.string, tags.special(tags.string)], class: 'tok-str' },
  { tag: [tags.number, tags.bool], class: 'tok-num' },
  { tag: tags.comment, class: 'tok-comment' },
  { tag: [tags.meta, tags.separator], class: 'tok-meta' },
  { tag: [tags.atom, tags.null], class: 'tok-atom' },
  { tag: tags.keyword, class: 'tok-meta' },
]);

// Enough TypeScript for reading generated tests: comments, strings, numbers, keywords and member names.
const KEYWORDS = /^(?:async|await|break|case|catch|class|const|constructor|continue|else|export|extends|for|from|function|if|import|let|new|of|private|readonly|return|throw|try|type|var|void|while)$/;
const typescript = StreamLanguage.define({
  startState: () => ({ comment: false, template: false }),
  token(stream, state) {
    if (state.comment) {
      state.comment = !stream.match(/^.*?\*\//);
      if (state.comment) stream.skipToEnd();
      return 'comment';
    }
    if (state.template) {
      state.template = !stream.match(/^(?:\\.|[^\\`])*`/);
      if (state.template) stream.skipToEnd();
      return 'string';
    }
    if (stream.eatSpace()) return null;
    if (stream.match('//')) {
      stream.skipToEnd();
      return 'comment';
    }
    if (stream.match('/*')) {
      state.comment = true;
      return 'comment';
    }
    if (stream.eat('`')) {
      state.template = true;
      return 'string';
    }
    if (stream.match(/^'(?:\\.|[^'\\])*'?/) || stream.match(/^"(?:\\.|[^"\\])*"?/)) return 'string';
    if (stream.match(/^\d+(?:\.\d+)?/)) return 'number';
    if (stream.match(/^\.[\p{L}_$][\p{L}\p{N}_$]*/u)) return 'propertyName';
    const word = stream.match(/^[\p{L}_$][\p{L}\p{N}_$]*/u);
    if (word) return /^(?:true|false|null|undefined|this)$/.test(word[0]) ? 'atom' : KEYWORDS.test(word[0]) ? 'keyword' : null;
    stream.next();
    return null;
  },
});

/** CodeMirror 6 editor: YAML, or `language: 'ts'` for generated code. onChange(text) fires on every edit. */
export function createEditor(parent, text, onChange, { language = 'yaml', readOnly = false } = {}) {
  const view = new EditorView({
    doc: text,
    parent,
    extensions: [
      basicSetup,
      language === 'ts' ? typescript : yaml(),
      EditorView.editable.of(!readOnly),
      // A read-only view must still be reachable and scrollable with the keyboard.
      readOnly ? EditorView.contentAttributes.of({ tabindex: '0', 'aria-readonly': 'true' }) : [],
      syntaxHighlighting(highlight),
      EditorView.lineWrapping,
      EditorView.updateListener.of((u) => u.docChanged && onChange(u.state.doc.toString())),
    ],
  });
  return {
    get text() {
      return view.state.doc.toString();
    },
    set(next) {
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: next } });
    },
    /** Moves the cursor to the start of a 1-based line and scrolls it to the top of the editor. */
    goToLine(n) {
      const line = view.state.doc.line(Math.min(Math.max(n, 1), view.state.doc.lines));
      view.dispatch({ selection: { anchor: line.from }, effects: EditorView.scrollIntoView(line.from, { y: 'start', yMargin: 8 }) });
      view.focus();
    },
    focus: () => view.focus(),
    destroy: () => view.destroy(),
  };
}
