import { useId, useLayoutEffect, useRef, useState } from 'react';
import { AtSign, Sigma, X } from 'lucide-react';
import {
  BUTTON_MESSAGE_CONTEXT,
  buttonMessageProperty,
  MAX_BUTTON_MESSAGE_LENGTH,
  MAX_BUTTON_MESSAGE_PARTS,
  type DbButtonMessage,
  type DbButtonMessagePart,
  type DbButtonVariable,
  type DbProperty,
} from '../../../../worker/src/lib/database-types';
import { databaseButtonVariableNames } from '../../../../worker/src/lib/database-button';
import { validateFormula } from '../../../../worker/src/lib/database-formula';
import { useI18n } from '../../i18n';
import type { WorkspaceMember } from '../../lib/api';

export function validButtonMessage(message: DbButtonMessage, properties: readonly DbProperty[]) {
  if (typeof message === 'string') return !!message.trim();
  return message.some((part) => part.type !== 'text' || part.text.trim()) &&
    message.every((part) => {
      if (part.type === 'formula') return !!part.source.trim() && !validateFormula(part.source, true);
      if (part.type === 'property')
        return properties.some((property) => property.id === part.propertyId && buttonMessageProperty(property));
      return true;
    });
}

export function DatabaseButtonMessage({ message, properties, members, variables, messageLabel, limit = MAX_BUTTON_MESSAGE_LENGTH, onChange }: {
  message: DbButtonMessage;
  properties: readonly DbProperty[];
  members?: readonly WorkspaceMember[];
  variables: readonly DbButtonVariable[];
  messageLabel?: string;
  limit?: number;
  onChange: (message: DbButtonMessage) => void;
}) {
  const { t } = useI18n();
  const fieldId = useId();
  const [choosingMention, setChoosingMention] = useState(false);
  const inputs = useRef(new Map<number, HTMLTextAreaElement>());
  const selection = useRef({ index: -1, start: 0, end: 0 });
  const nextFocus = useRef<{ index: number; caret: number } | undefined>(undefined);
  const parts: DbButtonMessagePart[] = typeof message === 'string' ? [{ type: 'text', text: message }] : message;
  const textLength = parts.reduce((length, part) => part.type === 'text' ? length + part.text.length : length, 0);
  const canInsert = parts.length <= MAX_BUTTON_MESSAGE_PARTS - 2;
  const sourceProperties = properties.filter(buttonMessageProperty);
  const variableNames = databaseButtonVariableNames(variables);
  const choose = useRef<HTMLSelectElement>(null);
  useLayoutEffect(() => {
    if (choosingMention) choose.current?.focus();
  }, [choosingMention]);
  useLayoutEffect(() => {
    const next = nextFocus.current;
    if (!next) return;
    nextFocus.current = undefined;
    const input = inputs.current.get(next.index);
    input?.focus();
    input?.setSelectionRange(next.caret, next.caret);
  }, [message]);
  const replace = (index: number, part: DbButtonMessagePart) => {
    if (typeof message === 'string' && part.type === 'text') onChange(part.text);
    else onChange(parts.map((old, at) => at === index ? part : old));
  };
  const insertFormulaReference = (index: number, source: string, kind: 'propId' | 'variable', id: string) => {
    if (!id) return;
    const field = inputs.current.get(index);
    const start = field?.selectionStart ?? source.length;
    const end = field?.selectionEnd ?? start;
    const text = `${kind}(${JSON.stringify(id)})`;
    nextFocus.current = { index, caret: start + text.length };
    replace(index, { type: 'formula', source: source.slice(0, start) + text + source.slice(end) });
  };
  const insert = (part: DbButtonMessagePart) => {
    if (!canInsert) return;
    const { index, start, end } = selection.current;
    const selected = parts[index];
    if (selected?.type === 'text') {
      const before: DbButtonMessagePart = { type: 'text', text: selected.text.slice(0, start) };
      const after: DbButtonMessagePart = { type: 'text', text: selected.text.slice(end) };
      nextFocus.current = { index: index + (part.type === 'formula' ? 1 : 2), caret: 0 };
      onChange([...parts.slice(0, index), before, part, after, ...parts.slice(index + 1)]);
    } else {
      nextFocus.current = { index: parts.length + (part.type === 'formula' ? 0 : 1), caret: 0 };
      onChange([...parts, part, { type: 'text', text: '' }]);
    }
    setChoosingMention(false);
  };
  const remove = (index: number) => {
    const next: DbButtonMessagePart[] = [];
    for (const [at, part] of parts.entries()) {
      if (at === index) continue;
      const previous = next.at(-1);
      if (previous?.type === 'text' && part.type === 'text') previous.text += part.text;
      else next.push({ ...part });
    }
    selection.current.index = -1;
    onChange(next.every(({ type }) => type === 'text')
      ? next.map((part) => part.type === 'text' ? part.text : '').join('') : next);
  };
  const insertMention = (value: string) => {
    const context = BUTTON_MESSAGE_CONTEXT.find((key) => value === `context:${key}`);
    const property = sourceProperties.find(({ id }) => value === `property:${id}`);
    const user = members?.find(({ id }) => value === `user:${id}`);
    const variable = variables.find(({ id }) => value === `variable:${id}`);
    if (context) insert({ type: 'context', value: context });
    else if (property) insert({ type: 'property', propertyId: property.id });
    else if (user) insert({ type: 'user', userId: user.id });
    else if (variable) insert({ type: 'variable', variableId: variable.id });
  };
  const register = (index: number, element: HTMLTextAreaElement | null) => {
    if (element) inputs.current.set(index, element);
    else inputs.current.delete(index);
  };
  return (
    <div className="qdb-button-message">
      {parts.map((part, index) => {
        if (part.type === 'text') {
          const remember = (field: HTMLTextAreaElement) => {
            selection.current = { index, start: field.selectionStart, end: field.selectionEnd };
          };
          return <label key={index}>
            {index === 0 ? messageLabel ?? t('dbx.button.notify.message') : t('dbx.button.notify.moreText')}
            <textarea ref={(element) => { register(index, element); }}
              maxLength={Math.max(0, limit - textLength + part.text.length)}
              value={part.text} onFocus={(event) => remember(event.currentTarget)}
              onSelect={(event) => remember(event.currentTarget)}
              onChange={(event) => {
                remember(event.currentTarget);
                replace(index, { type: 'text', text: event.currentTarget.value });
              }}
              onKeyDown={(event) => {
                const field = event.currentTarget;
                if (event.key === '@' && canInsert && !event.nativeEvent.isComposing &&
                  (!field.selectionStart || /\s/.test(field.value[field.selectionStart - 1]))) {
                  event.preventDefault();
                  remember(field);
                  setChoosingMention(true);
                }
              }} />
          </label>;
        }
        const formula = part.type === 'formula';
        const user = part.type === 'user' ? members?.find(({ id }) => id === part.userId) : undefined;
        const label = part.type === 'context' ? t(`dbx.button.notify.context.${part.value}`) :
          part.type === 'property' ? properties.find(({ id }) => id === part.propertyId)?.name ?? t('dbx.button.missingProperty') :
          part.type === 'variable' ? variables.find(({ id }) => id === part.variableId)?.name ?? t('dbx.button.variable.unavailable') :
          formula ? t('dbx.property.formula') : user?.name || user?.username || t('dbx.button.notify.unavailablePerson');
        const error = formula ? validateFormula(part.source, variableNames) : null;
        const errorId = `${fieldId}-${index}`;
        return <div className="qdb-button-message-part" key={index}>
          {formula ? <div className="qdb-button-message-formula">
            <label>
              {label}
              <textarea ref={(element) => { register(index, element); }}
                className="qdb-property-formula" maxLength={4000} spellCheck={false}
                placeholder={'prop("Price") * prop("Quantity")'} value={part.source} aria-invalid={!!error}
                aria-describedby={error ? errorId : undefined}
                onChange={(event) => replace(index, { type: 'formula', source: event.currentTarget.value })} />
            </label>
            <label>
              {t('dbx.button.formula.insertProperty')}
              <select value="" onChange={(event) => insertFormulaReference(index, part.source, 'propId', event.currentTarget.value)}>
                <option value="">{t('dbx.button.chooseProperty')}</option>
                {sourceProperties.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
              </select>
            </label>
            {!!variables.length && <label>
              {t('dbx.button.variable.insert')}
              <select value="" onChange={(event) => insertFormulaReference(index, part.source, 'variable', event.currentTarget.value)}>
                <option value="">{t('dbx.button.variable.choose')}</option>
                {variables.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
              </select>
            </label>}
            {error && <span id={errorId} className="qdb-property-error" role="status">{error}</span>}
          </div> : <span><AtSign size={14} aria-hidden="true" />{label}</span>}
          <button type="button" className="qdb-property-icon-button"
            aria-label={t('dbx.button.notify.removeMention', { name: label })} onClick={() => remove(index)}>
            <X size={14} aria-hidden="true" />
          </button>
        </div>;
      })}
      <div className="qdb-button-message-tools">
        <button type="button" className="qdb-property-text-button" disabled={!canInsert} aria-expanded={choosingMention}
          onClick={() => setChoosingMention(!choosingMention)}>
          <AtSign size={15} aria-hidden="true" />{t('dbx.button.notify.mention')}
        </button>
        <button type="button" className="qdb-property-text-button" disabled={!canInsert}
          onClick={() => insert({ type: 'formula', source: '' })}>
          <Sigma size={15} aria-hidden="true" />{t('dbx.property.formula')}
        </button>
      </div>
      {choosingMention && <label>
        {t('dbx.button.notify.chooseMention')}
        <select ref={choose} value="" onChange={(event) => insertMention(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.key !== 'Escape') return;
            event.preventDefault();
            event.stopPropagation();
            setChoosingMention(false);
            inputs.current.get(selection.current.index)?.focus();
          }}>
          <option value="">{t('dbx.button.notify.chooseMention')}</option>
          <optgroup label={t('dbx.button.notify.context.row')}>
            {BUTTON_MESSAGE_CONTEXT.map((key) =>
              <option key={key} value={`context:${key}`}>{t(`dbx.button.notify.context.${key}`)}</option>)}
          </optgroup>
          <optgroup label={t('dbx.button.chooseProperty')}>
            {sourceProperties.map(({ id, name }) => <option key={id} value={`property:${id}`}>{name}</option>)}
          </optgroup>
          {!!members?.length && <optgroup label={t('dbx.button.notify.people')}>
            {members.map(({ id, name, username }) => <option key={id} value={`user:${id}`}>{name || username}</option>)}
          </optgroup>}
          {!!variables.length && <optgroup label={t('dbx.button.variable.title')}>
            {variables.map(({ id, name }) => <option key={id} value={`variable:${id}`}>{name}</option>)}
          </optgroup>}
        </select>
      </label>}
    </div>
  );
}
