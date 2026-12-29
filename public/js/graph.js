/**
 * The relationship network, drawn with Cytoscape.
 *
 * Progressive enhancement: the mentions and relationships lists above the
 * canvas carry the same information as text, so nothing is lost when this does
 * not run. The container stays empty and a short status line explains why.
 *
 * The server has already applied the visibility rule at every hop, so whatever
 * arrives here is drawable as-is.
 */
(function () {
  'use strict';

  var container = document.getElementById('relationship-graph');
  var status = document.getElementById('graph-status');
  if (!container) return;

  function say(message) {
    if (status) status.textContent = message;
  }

  if (typeof window.cytoscape !== 'function') {
    say('The network view could not load its library.');
    return;
  }

  var LABEL_LENGTH = 48;
  var LABEL_WIDTH = 110;
  var GAP = 10;
  var PADDING = 20;
  // Large enough to read, small enough that a few items do not fill the canvas.
  var TEXT_ZOOM = 1.15;

  /** A title short enough to sit under its node; the full one is on its page. */
  function shorten(title) {
    if (title.length <= LABEL_LENGTH) return title;
    return title.slice(0, LABEL_LENGTH - 1).trimEnd() + '…';
  }

  function overlapOf(a, b) {
    return {
      x: Math.min(a.x2, b.x2) - Math.max(a.x1, b.x1),
      y: Math.min(a.y2, b.y2) - Math.max(a.y1, b.y1),
    };
  }

  /**
   * Spreads the drawing over the canvas, leaving the text its own size.
   *
   * The layout comes out small and roughly square whatever it is drawn in.
   * Fitting that to the canvas magnified the titles until they collided, and
   * left too little line between two nodes to print a connection's name on.
   */
  function fillCanvas(cy) {
    var box = cy.nodes().boundingBox({
      includeEdges: false,
      includeLabels: false,
      includeOverlays: false,
    });
    // Titles hang outside the outermost nodes, so they are left room.
    var width = cy.width() / TEXT_ZOOM - 2 * PADDING - LABEL_WIDTH;
    var height = cy.height() / TEXT_ZOOM - 2 * PADDING - 50;
    var x = Math.min(Math.max(width / Math.max(box.w, 1), 1), 4);
    var y = Math.min(Math.max(height / Math.max(box.h, 1), 1), 4);

    cy.nodes().positions(function (node) {
      var at = node.position();
      return { x: at.x * x, y: at.y * y };
    });
  }

  /**
   * Moves nodes apart until no title covers another node or its title.
   *
   * The force layout places the nodes and knows nothing of the titles under
   * them. This pass takes the result and pushes each touching pair apart along
   * whichever axis needs the smaller move, which keeps the shape it found.
   */
  function separate(cy) {
    var boxes = cy.nodes().map(function (node) {
      var box = node.boundingBox({ includeEdges: false, includeOverlays: false });
      return {
        node: node,
        dx: 0,
        dy: 0,
        x1: box.x1 - GAP / 2,
        x2: box.x2 + GAP / 2,
        y1: box.y1 - GAP / 2,
        y2: box.y2 + GAP / 2,
      };
    });

    function move(box, x, y) {
      box.x1 += x;
      box.x2 += x;
      box.dx += x;
      box.y1 += y;
      box.y2 += y;
      box.dy += y;
    }

    for (var round = 0, moved = true; moved && round < 500; round += 1) {
      moved = false;
      for (var i = 0; i < boxes.length; i += 1) {
        for (var j = i + 1; j < boxes.length; j += 1) {
          var a = boxes[i];
          var b = boxes[j];
          var overlap = overlapOf(a, b);
          if (overlap.x <= 0.5 || overlap.y <= 0.5) continue;
          moved = true;
          if (overlap.x < overlap.y) {
            var x = (a.x1 + a.x2 <= b.x1 + b.x2 ? -1 : 1) * (overlap.x / 2);
            move(a, x, 0);
            move(b, -x, 0);
          } else {
            var y = (a.y1 + a.y2 <= b.y1 + b.y2 ? -1 : 1) * (overlap.y / 2);
            move(a, 0, y);
            move(b, 0, -y);
          }
        }
      }
    }

    cy.batch(function () {
      boxes.forEach(function (box) {
        box.node.shift({ x: box.dx, y: box.dy });
      });
    });
  }

  /**
   * Hides the relationship names that would land on a title or on each other.
   *
   * Pointing at a node writes its connections out under the drawing, and the
   * lists above always carry every one of them.
   */
  function declutterEdgeLabels(cy) {
    var taken = cy.nodes().map(function (node) {
      return node.boundingBox({ includeEdges: false, includeOverlays: false });
    });

    cy.edges('[relation != "mentioned"]').forEach(function (edge) {
      var box = edge.boundingBox({
        includeNodes: false,
        includeEdges: false,
        includeLabels: true,
        includeOverlays: false,
      });
      var clash = taken.some(function (other) {
        var overlap = overlapOf(box, other);
        return overlap.x > 0 && overlap.y > 0;
      });
      if (clash) edge.addClass('quiet');
      else taken.push(box);
    });
  }

  /**
   * Writes out a node's connections under the drawing.
   *
   * In words rather than back on the lines: a name was left off because
   * something was in its way, and that is still there. The list stays after
   * the pointer leaves, so that the page does not jump.
   */
  function describe(node) {
    var list = document.getElementById('graph-connections');
    var edges = node.connectedEdges('[relation != "mentioned"]');
    if (!list) return;

    list.replaceChildren.apply(
      list,
      edges.map(function (edge) {
        var item = document.createElement('li');
        var name = document.createElement('em');
        name.textContent = edge.data('label');
        item.append(edge.source().data('title'), ' ', name, ' ', edge.target().data('title'));
        return item;
      }),
    );
    list.hidden = edges.length === 0;
  }

  var url = container.getAttribute('data-graph-url');
  if (!url) return;

  say('Loading connections…');

  fetch(url, { credentials: 'same-origin', headers: { Accept: 'application/json' } })
    .then(function (response) {
      if (!response.ok) throw new Error('Could not load connections (' + response.status + ').');
      return response.json();
    })
    .then(function (graph) {
      if (!graph.nodes || graph.nodes.length <= 1) {
        say(
          graph.year
            ? 'No connections recorded for ' + graph.year + '.'
            : 'No connections recorded yet.',
        );
        return;
      }

      var elements = [];

      graph.nodes.forEach(function (node) {
        elements.push({
          data: {
            id: String(node.id),
            label: shorten(node.title),
            title: node.title,
            href: node.href,
            kind: node.kind,
            centre: node.distance === 0 ? 'yes' : 'no',
          },
        });
      });

      graph.edges.forEach(function (edge, index) {
        elements.push({
          data: {
            id: 'e' + index,
            source: String(edge.source),
            target: String(edge.target),
            // The server folded the office and the period into `display`,
            // so the drawing and the list above it read the same way.
            label: edge.display || edge.label,
            relation: edge.relation,
          },
        });
      });

      // More items need more room, or fitting them in shrinks the titles.
      container.style.height = Math.min(Math.max(420, 300 + graph.nodes.length * 20), 760) + 'px';

      var cy = window.cytoscape({
        container: container,
        elements: elements,
        // Colours are read from the stylesheet's custom properties so the
        // drawing matches the rest of the site in one place.
        style: [
          {
            selector: 'node',
            style: {
              'background-color': '#7a2e2e',
              label: 'data(label)',
              'font-size': '11px',
              'font-family': 'system-ui, sans-serif',
              color: '#1a1a1a',
              'text-valign': 'bottom',
              'text-margin-y': 4,
              'text-wrap': 'wrap',
              'text-max-width': LABEL_WIDTH + 'px',
              'text-background-color': '#ffffff',
              'text-background-opacity': 0.85,
              width: 18,
              height: 18,
            },
          },
          {
            selector: 'node[centre = "yes"]',
            style: { 'background-color': '#1a1a1a', width: 26, height: 26, 'font-weight': 'bold' },
          },
          {
            selector: 'edge',
            style: {
              width: 1.5,
              'line-color': '#d8d4cc',
              'target-arrow-color': '#d8d4cc',
              'target-arrow-shape': 'triangle',
              'curve-style': 'bezier',
              label: 'data(label)',
              'font-size': '9px',
              color: '#5c5c5c',
              'text-rotation': 'autorotate',
              'text-background-color': '#ffffff',
              'text-background-opacity': 1,
              'text-background-padding': 2,
            },
          },
          {
            // Mentions are inferred from prose; relationships were asserted.
            // They are drawn differently because they mean different things.
            selector: 'edge[relation = "mentioned"]',
            // The dotted line already says "mentions", so the word is left off.
            style: { 'line-style': 'dashed', 'line-color': '#c9c4ba', label: '' },
          },
          { selector: 'edge.quiet', style: { label: '' } },
          {
            selector: 'edge.pointed[relation != "mentioned"]',
            style: { 'line-color': '#7a2e2e', 'target-arrow-color': '#7a2e2e' },
          },
        ],
        layout: {
          name: 'cose',
          animate: false,
          padding: PADDING,
          nodeRepulsion: 6000,
        },
        minZoom: 0.2,
        maxZoom: 2.5,
      });

      fillCanvas(cy);
      separate(cy);
      declutterEdgeLabels(cy);
      cy.fit(undefined, PADDING);
      if (cy.zoom() > TEXT_ZOOM) {
        cy.zoom(TEXT_ZOOM);
        cy.center();
      }

      cy.on('mouseover', 'node', function (event) {
        event.target.connectedEdges().addClass('pointed');
        describe(event.target);
      });
      cy.on('mouseout', 'node', function (event) {
        event.target.connectedEdges().removeClass('pointed');
      });

      cy.on('tap', 'node', function (event) {
        var href = event.target.data('href');
        if (href) window.location.assign(href);
      });

      say(
        graph.nodes.length -
          1 +
          ' connected item' +
          (graph.nodes.length === 2 ? '' : 's') +
          (graph.truncated ? ' (showing the closest ones)' : '') +
          '. Select a node to open its page.',
      );
    })
    .catch(function (error) {
      say(error.message);
    });
})();
