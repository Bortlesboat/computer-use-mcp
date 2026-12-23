"""Prints the visible elements of every window from the accessibility tree, with the center of each in screenshot pixels.

Usage: python3 elements.py <screen width> <screen height> <screenshot pixels per screen pixel>
"""
import sys

import gi

gi.require_version('Atspi', '2.0')
from gi.repository import Atspi, GLib  # noqa: E402

State = Atspi.StateType
LAYOUT = {'filler', 'panel', 'section', 'scroll pane', 'split pane', 'viewport', 'separator', 'grouping', 'document web', 'internal frame', 'tool bar', 'menu bar'}
CHECKABLE = {'check box', 'radio button', 'toggle button', 'check menu item', 'radio menu item'}

width, height, scale = map(float, sys.argv[1:])


def line(node, states, role, box):
    text = node.get_text_iface()
    content = Atspi.Text.get_text(text, 0, min(200, Atspi.Text.get_character_count(text))).replace('\ufffc', '').strip() if text else ''
    editable = states.contains(State.EDITABLE)
    name = (node.get_name() or ('' if editable else content)).strip()
    checkable = role in CHECKABLE
    if role in LAYOUT or not (name or editable or checkable):
        return None
    if role == 'label' and any(relation.get_relation_type() == Atspi.RelationType.LABEL_FOR for relation in node.get_relation_set()):
        return None  # The element it belongs to has the same name.
    parts = [f'{role} "{name}" ({round((box.x + box.width / 2) * scale)}, {round((box.y + box.height / 2) * scale)})']
    if editable:
        parts.append(f'contains "{content}"')
    if checkable:
        parts.append('checked' if states.contains(State.CHECKED) or states.contains(State.PRESSED) else 'not checked')
    for state, word in ((State.FOCUSED, 'focused'), (State.SELECTED, 'selected')):
        if states.contains(state):
            parts.append(word)
    if not states.contains(State.SENSITIVE) and not states.contains(State.ENABLED):
        parts.append('disabled')
    return ' '.join(parts)


def walk(node):
    states = node.get_state_set()
    if not states.contains(State.SHOWING):
        return
    component = node.get_component_iface()
    box = component.get_extents(Atspi.CoordType.SCREEN) if component else None
    on_screen = box and box.width > 0 and 0 <= box.x + box.width / 2 < width and 0 <= box.y + box.height / 2 < height
    if on_screen:
        described = line(node, states, node.get_role_name(), box)
        if described:
            print(described)
    for index in range(node.get_child_count()):
        child = node.get_child_at_index(index)
        if child:
            walk(child)


Atspi.init()
desktop = Atspi.get_desktop(0)
for app in filter(None, map(desktop.get_child_at_index, range(desktop.get_child_count()))):
    for window in filter(None, map(app.get_child_at_index, range(app.get_child_count()))):
        try:
            if window.get_name() and window.get_state_set().contains(State.SHOWING):
                print(f'\nWindow "{window.get_name()}"' + (' (active)' if window.get_state_set().contains(State.ACTIVE) else ''))
                for index in range(window.get_child_count()):
                    walk(window.get_child_at_index(index))
        except GLib.Error:
            pass  # It closed while we were reading it.
