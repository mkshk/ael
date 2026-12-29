// How the editor draws AEL's document blocks (decision 0025's node schema): Plate's own elements where
// they render as the right HTML tag, and these for the rest. Pictures are data: URLs only (the engine keeps
// no other kind), so showing a document never fetches from the web; links are shown, not followed.
import { isOrderedList } from '@platejs/list';
import { useTodoListElement, useTodoListElementState } from '@platejs/list/react';
import { PlateElement, type PlateElementProps, type RenderNodeWrapper } from 'platejs/react';
import type { TElement } from 'platejs';

export const SAFE_PICTURE = /^data:image\/(png|jpeg|gif|webp|svg\+xml);base64,[A-Za-z0-9+/=\s]+$/;
export const SAFE_LINK = /^(https?:\/\/|mailto:)/i;

export function LinkElement(props: PlateElementProps): React.JSX.Element {
  const url = typeof props.element.url === 'string' && SAFE_LINK.test(props.element.url) ? props.element.url : undefined;
  return (
    <PlateElement
      {...props}
      as="a"
      attributes={{
        ...props.attributes,
        // Links are not followed from the editor (the app's window must not navigate); the address shows on hover.
        title: url,
        onClick: (event: React.MouseEvent) => event.preventDefault(),
      }}
      className="ael-doc-link"
    >
      {props.children}
    </PlateElement>
  );
}

export function ImageElement(props: PlateElementProps): React.JSX.Element {
  const url = typeof props.element.url === 'string' && SAFE_PICTURE.test(props.element.url) ? props.element.url : null;
  const alt = typeof props.element.alt === 'string' ? props.element.alt : '';
  return (
    <PlateElement {...props} className="ael-doc-figure">
      <figure contentEditable={false} className="select-none">
        {url ? <img src={url} alt={alt} draggable={false} /> : <div className="ael-doc-missing">{alt}</div>}
        {alt && <figcaption>{alt}</figcaption>}
      </figure>
      {props.children}
    </PlateElement>
  );
}

export function TableElement(props: PlateElementProps): React.JSX.Element {
  return (
    <PlateElement {...props} as="div" className="ael-doc-table">
      <table>
        <tbody>{props.children}</tbody>
      </table>
    </PlateElement>
  );
}

export function TableRowElement(props: PlateElementProps): React.JSX.Element {
  return <PlateElement {...props} as="tr" />;
}

export function TableCellElement(props: PlateElementProps): React.JSX.Element {
  return <PlateElement {...props} as="td" />;
}

export function TableHeaderCellElement(props: PlateElementProps): React.JSX.Element {
  return <PlateElement {...props} as="th" />;
}

function TodoMarker({ element }: { element: TElement }): React.JSX.Element {
  const state = useTodoListElementState({ element });
  const { checkboxProps } = useTodoListElement(state);
  return (
    <span contentEditable={false} className="ael-doc-todo">
      <input
        type="checkbox"
        aria-label={element.checked ? 'Done' : 'To do'}
        checked={!!checkboxProps.checked}
        onChange={(e) => checkboxProps.onCheckedChange(e.target.checked)}
        onMouseDown={checkboxProps.onMouseDown}
      />
    </span>
  );
}

/** Wraps a block that is a list item (listStyleType) in its list, as Plate's indent lists do. */
export const ListWrapper: RenderNodeWrapper = ({ element }) => {
  if (!element.listStyleType) return undefined;
  return function List(props: PlateElementProps) {
    const style = String(props.element.listStyleType);
    const todo = style === 'todo';
    const Tag = isOrderedList(props.element) ? 'ol' : 'ul';
    return (
      <Tag
        className="ael-doc-list"
        data-style={style}
        style={{ listStyleType: todo ? 'none' : style }}
        start={typeof props.element.listStart === 'number' ? props.element.listStart : undefined}
      >
        <li className={todo ? 'ael-doc-todo-item' : undefined} data-checked={todo && props.element.checked ? 'true' : undefined}>
          {todo && <TodoMarker element={props.element} />}
          {props.children}
        </li>
      </Tag>
    );
  };
};
