// Interactive OpenUI components: inputs, forms and buttons that read and write `$variables`.
// Same names and argument order as the generic OpenUI kit, so the generated guide's examples
// (Filters, Forms, Action) work unchanged. Built only from our shadcn classes and Tailwind
// (no runtime styles, no data: images) because of the CSP.
import { createContext, useContext, useEffect, useId, useMemo } from 'react';
import {
  defineComponent, reactive, action, useTriggerAction, useFormName, useFormValidation, useCreateFormValidation,
  useIsStreaming, useStateField, parseStructuredRules, FormNameContext, FormValidationContext, ACTION_STEPS
} from '@openuidev/react-lang';
import { z } from 'zod/v4';
import { buttonVariants } from '../shadcn/button';
import { inputClassName } from '../shadcn/input';
import { textareaClassName } from '../shadcn/textarea';
import { nativeSelectClassName } from '../shadcn/native-select';
import { cn } from '../../lib/utils';

const rules = z.object({
  required: z.boolean().optional(), email: z.boolean().optional(), url: z.boolean().optional(), numeric: z.boolean().optional(),
  min: z.number().optional(), max: z.number().optional(), minLength: z.number().optional(), maxLength: z.number().optional(), pattern: z.string().optional()
}).optional().describe('validation, object syntax: {required: true, email: true, minLength: 8, max: 100, pattern: "^[A-Z]"}');

/** Field state (bound `$variable` or form field) plus validation registration, shared by every input. */
function useField(props) {
  const streaming = useIsStreaming();
  const validation = useFormValidation();
  const field = useStateField(props.name, props.value);
  const parsed = useMemo(() => parseStructuredRules(props.rules), [props.rules]);
  const checked = parsed.length > 0;
  useEffect(() => {
    if (streaming || !checked || !validation) return undefined;
    validation.registerField(field.name, parsed, () => field.value);
    return () => validation.unregisterField(field.name);
  }, [field.name, field.value, validation, checked, streaming, parsed]);
  const error = validation?.errors?.[field.name];
  const id = useContext(FieldIdContext);
  return {
    field, streaming, error, id,
    change(value) { field.setValue(value); if (checked) validation?.clearFieldError(field.name); },
    commit(value) { if (checked) validation?.validateField(field.name, value, parsed); },
    focus() { validation?.clearFieldError(field.name); }
  };
}
const invalid = 'aria-[invalid=true]:border-destructive';
// Page-unique element id for the field inside a FormControl (field names like "title" would clash with the page).
const FieldIdContext = createContext(undefined);

const Input = defineComponent({
  name: 'Input', description: 'Single-line text field. type: text (default) | email | password | number | url. The last argument binds a $variable.',
  props: z.object({ name: z.string(), placeholder: z.string().optional(), type: z.enum(['text', 'email', 'password', 'number', 'url']).optional(), rules, value: reactive(z.string().optional()) }),
  component: ({ props }) => {
    const { field, streaming, error, id, change, commit, focus } = useField(props);
    return <input id={id} name={field.name} type={props.type || 'text'} placeholder={props.placeholder || ''} value={field.value ?? ''} disabled={streaming} aria-invalid={error ? true : undefined}
      className={cn(inputClassName, invalid)} onFocus={focus} onChange={event => change(event.target.value)} onBlur={event => commit(event.target.value)} />;
  }
});
const TextArea = defineComponent({
  name: 'TextArea', description: 'Multi-line text field. Optional rows (default 3). The last argument binds a $variable.',
  props: z.object({ name: z.string(), placeholder: z.string().optional(), rows: z.number().optional(), rules, value: reactive(z.string().optional()) }),
  component: ({ props }) => {
    const { field, streaming, error, id, change, commit, focus } = useField(props);
    return <textarea id={id} name={field.name} rows={Math.min(20, Math.max(1, Math.round(props.rows ?? 3)))} placeholder={props.placeholder || ''} value={field.value ?? ''} disabled={streaming} aria-invalid={error ? true : undefined}
      className={cn(textareaClassName, invalid)} onFocus={focus} onChange={event => change(event.target.value)} onBlur={event => commit(event.target.value)} />;
  }
});
const SelectItem = defineComponent({ name: 'SelectItem', description: 'One option of a Select: value, label.', props: z.object({ value: z.string(), label: z.string() }), component: () => null });
const Select = defineComponent({
  name: 'Select', description: 'Dropdown. items are SelectItem(value, label). The last argument binds a $variable (e.g. a filter used in Query args).',
  props: z.object({ name: z.string(), items: z.array(SelectItem.ref), placeholder: z.string().optional(), rules, value: reactive(z.string().optional()) }),
  component: ({ props }) => {
    const { field, streaming, error, id, change, commit } = useField(props);
    const items = (props.items ?? []).map(item => item?.props ?? item).filter(item => item && typeof item.value === 'string' && item.value);
    const value = field.value ?? '';
    return (
      <select id={id} name={field.name} value={value} disabled={streaming} aria-invalid={error ? true : undefined} className={cn(nativeSelectClassName, invalid)}
        onChange={event => { change(event.target.value); commit(event.target.value); }}>
        {!items.some(item => item.value === value) ? <option value={value} disabled>{props.placeholder || 'Select…'}</option> : null}
        {items.map((item, index) => <option key={index} value={item.value}>{item.label || item.value}</option>)}
      </select>
    );
  }
});
const CheckBoxItem = defineComponent({ name: 'CheckBoxItem', description: 'One checkbox: label, description, name, defaultChecked?.', props: z.object({ label: z.string(), description: z.string().optional(), name: z.string(), defaultChecked: z.boolean().optional() }), component: () => null });
const CheckBoxGroup = defineComponent({
  name: 'CheckBoxGroup', description: 'Checkboxes. items are CheckBoxItem(label, description, name, defaultChecked?); the value is an object {itemName: true|false}.',
  props: z.object({ name: z.string(), items: z.array(CheckBoxItem.ref), rules, value: reactive(z.record(z.string(), z.boolean()).optional()) }),
  component: ({ props }) => {
    const { field, streaming, id, change, commit } = useField(props);
    const items = (props.items ?? []).map(item => item?.props ?? item).filter(item => item?.name);
    const current = () => Object.fromEntries(items.map(item => [item.name, field.value?.[item.name] ?? item.defaultChecked ?? false]));
    const now = current();
    return <div role="group" aria-labelledby={id ? `${id}-label` : undefined} className="flex flex-col gap-2">{items.map(item => (
      <label key={item.name} className="flex items-start gap-2 text-sm">
        <input type="checkbox" name={`${field.name}.${item.name}`} checked={now[item.name]} disabled={streaming} className="mt-0.5 size-4 accent-[var(--accent)]"
          onChange={event => { const next = { ...current(), [item.name]: event.target.checked }; change(next); commit(Object.values(next).some(Boolean) ? next : undefined); }} />
        <span className="flex flex-col"><span className="font-medium">{item.label}</span>{item.description ? <span className="text-xs text-muted-foreground">{item.description}</span> : null}</span>
      </label>
    ))}</div>;
  }
});
const RadioItem = defineComponent({ name: 'RadioItem', description: 'One radio option: label, description, value.', props: z.object({ label: z.string(), description: z.string().optional(), value: z.string() }), component: () => null });
const RadioGroup = defineComponent({
  name: 'RadioGroup', description: 'Pick exactly one. items are RadioItem(label, description, value). Optional defaultValue. The last argument binds a $variable.',
  props: z.object({ name: z.string(), items: z.array(RadioItem.ref), defaultValue: z.string().optional(), rules, value: reactive(z.string().optional()) }),
  component: ({ props }) => {
    const { field, streaming, id, change, commit } = useField(props);
    const items = (props.items ?? []).map(item => item?.props ?? item).filter(item => typeof item?.value === 'string');
    const value = field.value ?? props.defaultValue;
    return <div role="radiogroup" aria-labelledby={id ? `${id}-label` : undefined} className="flex flex-col gap-2">{items.map(item => (
      <label key={item.value} className="flex items-start gap-2 text-sm">
        <input type="radio" name={field.name} value={item.value} checked={value === item.value} disabled={streaming} className="mt-0.5 size-4 accent-[var(--accent)]"
          onChange={() => { change(item.value); commit(item.value); }} />
        <span className="flex flex-col"><span className="font-medium">{item.label}</span>{item.description ? <span className="text-xs text-muted-foreground">{item.description}</span> : null}</span>
      </label>
    ))}</div>;
  }
});
const SwitchItem = defineComponent({ name: 'SwitchItem', description: 'One on/off switch: label, description, name, defaultChecked?.', props: z.object({ label: z.string().optional(), description: z.string().optional(), name: z.string(), defaultChecked: z.boolean().optional() }), component: () => null });
const SwitchGroup = defineComponent({
  name: 'SwitchGroup', description: 'On/off switches. items are SwitchItem(label, description, name, defaultChecked?); the value is an object {itemName: true|false}.',
  props: z.object({ name: z.string(), items: z.array(SwitchItem.ref), value: reactive(z.record(z.string(), z.boolean()).optional()) }),
  component: ({ props }) => {
    const { field, streaming, id, change } = useField(props);
    const items = (props.items ?? []).map(item => item?.props ?? item).filter(item => item?.name);
    const current = () => Object.fromEntries(items.map(item => [item.name, field.value?.[item.name] ?? item.defaultChecked ?? false]));
    const now = current();
    return <div role="group" aria-labelledby={id ? `${id}-label` : undefined} className="flex flex-col gap-2">{items.map(item => (
      <label key={item.name} className="flex items-center justify-between gap-3 text-sm">
        <span className="flex flex-col"><span className="font-medium">{item.label || item.name}</span>{item.description ? <span className="text-xs text-muted-foreground">{item.description}</span> : null}</span>
        <button type="button" role="switch" aria-checked={now[item.name]} disabled={streaming} data-switch={item.name}
          className={cn('relative inline-flex h-5 w-9 shrink-0 rounded-full border transition-colors', now[item.name] ? 'border-transparent bg-[var(--accent)]' : 'bg-muted')}
          onClick={() => change({ ...current(), [item.name]: !now[item.name] })}>
          <span className={cn('absolute top-0.5 size-3.5 rounded-full bg-background shadow transition-[left]', now[item.name] ? 'left-[18px]' : 'left-0.5')} />
        </button>
      </label>
    ))}</div>;
  }
});
const Slider = defineComponent({
  name: 'Slider', description: 'Numeric slider from min to max (optional step, defaultValue, label). The last argument binds a $variable (a number).',
  props: z.object({ name: z.string(), min: z.number(), max: z.number(), step: z.number().optional(), defaultValue: z.number().optional(), label: z.string().optional(), rules, value: reactive(z.number().optional()) }),
  component: ({ props }) => {
    const { field, streaming, id, change, commit } = useField(props);
    const raw = field.value ?? props.defaultValue ?? props.min;
    const value = Array.isArray(raw) ? Number(raw[0]) : Number(raw);
    return <div className="flex items-center gap-3 text-sm">
      {props.label ? <span className="text-muted-foreground">{props.label}</span> : null}
      <input type="range" id={id} name={field.name} min={props.min} max={props.max} step={props.step ?? 1} value={Number.isFinite(value) ? value : props.min} disabled={streaming} className="w-full accent-[var(--accent)]"
        onChange={event => change(Number(event.target.value))} onPointerUp={event => commit(Number(event.target.value))} onKeyUp={event => commit(Number(event.target.value))} />
      <span className="min-w-8 text-right tabular-nums" data-slider-value={field.name}>{Number.isFinite(value) ? value : ''}</span>
    </div>;
  }
});

const FormControl = defineComponent({
  name: 'FormControl', description: 'A labelled field: label, input (Input, TextArea, Select, CheckBoxGroup, RadioGroup, SwitchGroup or Slider), optional hint. Shows the validation error.',
  props: z.object({ label: z.string(), input: z.union([Input.ref, TextArea.ref, Select.ref, CheckBoxGroup.ref, RadioGroup.ref, SwitchGroup.ref, Slider.ref]), hint: z.string().optional() }),
  component: ({ props, renderNode }) => {
    const validation = useFormValidation();
    const id = useId();
    const input = props.input;
    const raw = input?.type === 'element' ? input.props?.name : undefined;
    const name = typeof raw === 'object' && raw?.name ? raw.name : raw;
    const error = name ? validation?.errors?.[name] : undefined;
    const required = input?.type === 'element' && input.props?.rules?.required === true;
    return <div className="flex flex-col gap-1.5">
      <label htmlFor={id} id={`${id}-label`} className="text-sm font-medium">{props.label}{required ? <span className="ml-0.5 text-destructive" aria-hidden="true">*</span> : null}</label>
      <FieldIdContext.Provider value={id}>{renderNode(props.input)}</FieldIdContext.Provider>
      {error ? <p role="alert" className="m-0 text-xs text-destructive">{error}</p> : props.hint ? <p className="m-0 text-xs text-muted-foreground">{props.hint}</p> : null}
    </div>;
  }
});

const variants = { primary: 'default', secondary: 'secondary', tertiary: 'ghost', ghost: 'ghost' };
const Button = defineComponent({
  name: 'Button', description: 'Button. action: one step (@Run, @ToAssistant, @OpenUrl, @Set, @Reset, @StartChat) or Action([...]); without an action it sends its label to the assistant. variant: primary (default) | secondary | tertiary; type: normal | destructive. A primary button inside a Form validates the form first.',
  props: z.object({ label: z.string(), action: action().optional(), variant: z.enum(['primary', 'secondary', 'tertiary']).optional(), type: z.enum(['normal', 'destructive']).optional() }),
  component: ({ props }) => <ActionButton label={props.label} plan={props.action} variant={props.variant ?? 'primary'} destructive={props.type === 'destructive'} />
});
const Buttons = defineComponent({
  name: 'Buttons', description: 'A row (default) or column of Button components.',
  props: z.object({ buttons: z.array(Button.ref), direction: z.enum(['row', 'column']).optional() }),
  component: ({ props, renderNode }) => <div className={cn('flex gap-2', props.direction === 'column' ? 'flex-col items-start' : 'flex-row flex-wrap')}>{renderNode(props.buttons)}</div>
});
/** Steps that hand values on (to the assistant, a write, a custom action) need a valid form first. */
export function needsValidation(plan) {
  if (!plan?.steps) return true;
  return plan.steps.some(step => step.type === ACTION_STEPS.ToAssistant || step.type === 'custom_action' || (step.type === ACTION_STEPS.Run && step.refType === 'mutation'));
}
export function ActionButton({ label, plan, variant = 'outline', destructive = false, size }) {
  const trigger = useTriggerAction();
  const formName = useFormName();
  const validation = useFormValidation();
  const streaming = useIsStreaming();
  const look = destructive ? 'destructive' : variants[variant] ?? variant;
  return <button type="button" disabled={streaming} className={buttonVariants({ variant: look, size: size ?? 'sm' })} onClick={() => {
    if (validation && variant === 'primary' && needsValidation(plan) && !validation.validateForm()) return;
    void trigger(label, formName, plan);
  }}>{label}</button>;
}

const Form = defineComponent({
  name: 'Form', description: 'Form: name, buttons (a Button or Buttons), fields (FormControl list). Field values are kept under the form name; a primary button validates the fields first.',
  props: z.object({ name: z.string(), buttons: z.union([Buttons.ref, Button.ref]), fields: z.array(FormControl.ref).default([]) }),
  component: ({ props, renderNode }) => <FormView name={props.name} fields={props.fields} buttons={props.buttons} renderNode={renderNode} />
});
function FormView({ name, fields, buttons, renderNode }) {
  const validation = useCreateFormValidation();
  return <FormValidationContext.Provider value={validation}><FormNameContext.Provider value={name}>
    <div role="form" aria-label={name} data-form={name} className="flex flex-col gap-4">{renderNode(fields)}<div className="flex flex-wrap gap-2">{renderNode(buttons)}</div></div>
  </FormNameContext.Provider></FormValidationContext.Provider>;
}

const sizes = { small: 'text-xs', default: 'text-sm', large: 'text-base', 'small-heavy': 'text-xs font-semibold', 'large-heavy': 'text-base font-semibold' };
const TextContent = defineComponent({
  name: 'TextContent', description: 'Text block. Optional size: small | default | large | small-heavy | large-heavy.',
  props: z.object({ text: z.string(), size: z.enum(['small', 'default', 'large', 'small-heavy', 'large-heavy']).optional() }),
  component: ({ props }) => <p className={cn('m-0 whitespace-pre-wrap leading-relaxed', sizes[props.size ?? 'default'] ?? sizes.default)}>{props.text}</p>
});

export const formComponents = [Input, TextArea, Select, SelectItem, CheckBoxGroup, CheckBoxItem, RadioGroup, RadioItem, SwitchGroup, SwitchItem, Slider, FormControl, Form, Button, Buttons, TextContent];
export const formGroups = [
  { name: 'Inputs and forms', components: ['Form', 'FormControl', 'Input', 'TextArea', 'Select', 'SelectItem', 'CheckBoxGroup', 'CheckBoxItem', 'RadioGroup', 'RadioItem', 'SwitchGroup', 'SwitchItem', 'Slider'],
    notes: ['Bind an input to a $variable (last argument) to drive Query args, conditionals or @ToAssistant context; inside a Form the values are also sent with the form.'] },
  { name: 'Buttons', components: ['Button', 'Buttons', 'Btn'], notes: ['Btn(label, action) is the compact outline button; Button adds variant/type and form validation.'] }
];
