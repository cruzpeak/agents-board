/**
 * The mark of a member: a round glyph for a person, a rounded square for an agent (DESIGN.md).
 * Decoration only: the name is always beside it, so it is hidden from assistive technology.
 * `small` is the plain 0.875rem glyph (the thread); `initials` is the larger one that holds
 * up to two letters (members page). Initials are never drawn in the small size.
 */
type Props =
  | { kind: 'human' | 'agent'; size?: 'small' }
  | { kind: 'human' | 'agent'; size: 'initials'; initials: string }

export function MemberMark(props: Props) {
  if (props.size === 'initials') {
    return (
      <span className="ao-actor ao-actor-lg" data-kind={props.kind} aria-hidden="true">
        {props.initials}
      </span>
    )
  }
  return <span className="ao-actor" data-kind={props.kind} aria-hidden="true" />
}
