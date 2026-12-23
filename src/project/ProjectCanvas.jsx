import React, { useMemo } from 'react';
import { ExcerptCard } from './ExcerptCard.jsx';
import { TabCard } from './TabCard.jsx';
import {
  DEFAULT_VIEWPORT,
  ZOOM_STEP,
  excerptConnectorPath,
  layoutProjectCanvas,
} from './canvasLayout.js';
import { excerptNodeKey, linkExcerpts } from './excerptLinks.js';
import { useCanvasViewport } from './useCanvasViewport.js';
import { CanvasNode } from './CanvasNode.jsx';
import { useNodePositions } from './useNodePositions.js';
import { useOpenChats } from './useOpenChats.js';
import { useExcerptFocus } from './useExcerptFocus.js';
import { isChatEvidence } from './useChatEvidence.js';

const NO_EXCERPTS = [];
const NO_PAGE_NUMBER = () => null;

/**
 * Pannable, zoomable surface with draggable tab and excerpt cards. Excerpts stack under
 * their page's card, linked by a connector, and follow it until dragged themselves.
 * Card positions and open chats live in component state (keyed by tab id or excerpt
 * node key) and reset on page reload.
 *
 * @param {object} props
 * @param {object[]} props.tabs
 * @param {function(string|undefined): (number|null)} [props.pageNumberOf] A page's number in the
 *   project chat, by URL (see `useProjectPages`); labels the cards.
 * @param {object[]} [props.excerpts] The project's excerpts, oldest first.
 * @param {import('./useChatEvidence.js').ChatEvidence[]} [props.chatEvidence] Picked chat
 *   highlight: an unsaved card that stacks and links like an excerpt, with Close instead of a fold or Delete.
 * @param {function(string): void} [props.onDismissChatEvidence] Closes an evidence card by id.
 * @param {{activateTab: function(number): Promise<void>}} props.tabsHost
 * @param {function(object, {id: string, onClose: function(): void}): import('react').ReactNode} [props.renderPageChat]
 *   Renders a tab's chat drawer (`id` is the one its fold controls); without it
 *   cards have no chat fold.
 * @param {function(object, {id: string, onClose: function(): void}): import('react').ReactNode} [props.renderExcerptChat]
 *   Renders an excerpt's chat drawer; without it excerpt cards have no chat fold.
 * @param {function(object): Promise<*>} [props.onDeleteExcerpt]
 * @param {string|null} [props.focusExcerptId] Unfolds this excerpt's chat once.
 * @param {function(string): *} [props.onFocusHandled] Called once a focus id has been handled.
 * @param {boolean} [props.active] Enables keyboard navigation while this view is visible.
 */
export function ProjectCanvas({
  tabs,
  pageNumberOf = NO_PAGE_NUMBER,
  excerpts = NO_EXCERPTS,
  chatEvidence = NO_EXCERPTS,
  onDismissChatEvidence,
  tabsHost,
  renderPageChat,
  renderExcerptChat,
  onDeleteExcerpt,
  focusExcerptId = null,
  onFocusHandled,
  active = true,
}) {
  const {
    layerRef,
    zoomLabelRef,
    viewportRef,
    surfaceRef,
    beginGesture,
    handleSurfacePointerDown,
    zoomFromCenter,
    resetViewport,
  } = useCanvasViewport({ active });
  const { openChats, setChatOpen, raiseNode, nodeZIndex } = useOpenChats();
  useExcerptFocus({ focusExcerptId, excerpts, renderExcerptChat, setChatOpen, onFocusHandled });

  const cards = useMemo(
    () => (chatEvidence.length ? [...excerpts, ...chatEvidence] : excerpts),
    [excerpts, chatEvidence],
  );
  const links = useMemo(() => linkExcerpts(tabs, cards), [tabs, cards]);
  const layout = useMemo(
    () =>
      layoutProjectCanvas(
        tabs.map((tab) => tab.id),
        links.byPage,
        links.orphans,
      ),
    [tabs, links],
  );

  const { pagePosition, excerptPosition, startDrag } = useNodePositions({
    layout,
    links,
    surfaceRef,
    viewportRef,
    beginGesture,
    raiseNode,
  });

  const { x, y, zoom } = DEFAULT_VIEWPORT;
  const dot = 24 * zoom;

  return (
    <div className="canvas-area">
      <div
        ref={surfaceRef}
        className="canvas-surface"
        data-testid="canvas-surface"
        style={{ backgroundSize: `${dot}px ${dot}px`, backgroundPosition: `${x}px ${y}px` }}
        onPointerDown={handleSurfacePointerDown}
      >
        <div
          ref={layerRef}
          className="canvas-layer"
          data-testid="canvas-layer"
          style={{ transform: `translate(${x}px, ${y}px) scale(${zoom})` }}
        >
          {links.pageOf.size > 0 && (
            <svg className="canvas-links" aria-hidden="true" width="1" height="1">
              {cards.map((excerpt) => {
                const page = links.pageOf.get(excerpt.id);
                if (!page) return null;
                return (
                  <path
                    key={excerpt.id}
                    className={`excerpt-link${isChatEvidence(excerpt) ? ' is-chat-evidence' : ''}`}
                    data-excerpt-id={excerpt.id}
                    d={excerptConnectorPath(pagePosition(page.id), excerptPosition(excerpt.id))}
                  />
                );
              })}
            </svg>
          )}
          {tabs.map((tab) => {
            const position = pagePosition(tab.id);
            const chatOpen = !!renderPageChat && openChats.has(tab.id);
            return (
              <CanvasNode
                key={tab.id}
                nodeKey={tab.id}
                position={position}
                chatOpen={chatOpen}
                zIndex={nodeZIndex(tab.id, chatOpen)}
                raiseNode={raiseNode}
                setChatOpen={setChatOpen}
                renderChat={renderPageChat && ((options) => renderPageChat(tab, options))}
                foldName={tab.title || tab.url || 'this page'}
                foldHint="Chat about this page"
              >
                <TabCard
                  tab={tab}
                  pageNumber={pageNumberOf(tab.url)}
                  tabsHost={tabsHost}
                  onDragStart={(event) => startDrag(tab.id, position, event)}
                />
              </CanvasNode>
            );
          })}
          {cards.map((excerpt) => {
            const key = excerptNodeKey(excerpt.id);
            const position = excerptPosition(excerpt.id);
            const page = links.pageOf.get(excerpt.id) || null;
            if (isChatEvidence(excerpt)) {
              return (
                <CanvasNode
                  key={key}
                  nodeKey={key}
                  position={position}
                  chatOpen={false}
                  zIndex={nodeZIndex(key, true)}
                  raiseNode={raiseNode}
                  setChatOpen={setChatOpen}
                >
                  <ExcerptCard
                    excerpt={excerpt}
                    page={page}
                    pageNumber={pageNumberOf(excerpt.url)}
                    tabsHost={tabsHost}
                    evidence
                    onClose={() => onDismissChatEvidence?.(excerpt.id)}
                    onDragStart={(event) => startDrag(key, position, event)}
                  />
                </CanvasNode>
              );
            }
            const chatOpen = !!renderExcerptChat && openChats.has(key);
            return (
              <CanvasNode
                key={key}
                nodeKey={key}
                position={position}
                chatOpen={chatOpen}
                zIndex={nodeZIndex(key, chatOpen)}
                raiseNode={raiseNode}
                setChatOpen={setChatOpen}
                renderChat={renderExcerptChat && ((options) => renderExcerptChat(excerpt, options))}
                foldName={`the excerpt from ${page?.title || excerpt.title || excerpt.url}`}
                foldHint="Chat about this excerpt"
              >
                <ExcerptCard
                  excerpt={excerpt}
                  page={page}
                  pageNumber={pageNumberOf(excerpt.url)}
                  tabsHost={tabsHost}
                  onDelete={() => onDeleteExcerpt?.(excerpt)}
                  onDragStart={(event) => startDrag(key, position, event)}
                />
              </CanvasNode>
            );
          })}
        </div>
      </div>
      <div className="canvas-controls" role="group" aria-label="Canvas zoom">
        <button type="button" onClick={() => zoomFromCenter(1 / ZOOM_STEP)} aria-label="Zoom out">
          −
        </button>
        <span ref={zoomLabelRef} className="canvas-zoom-level" aria-live="polite">
          {Math.round(zoom * 100)}%
        </span>
        <button type="button" onClick={() => zoomFromCenter(ZOOM_STEP)} aria-label="Zoom in">
          +
        </button>
        <button type="button" onClick={resetViewport}>
          Reset view
        </button>
      </div>
    </div>
  );
}
