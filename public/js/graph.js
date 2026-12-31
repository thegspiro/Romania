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

  // The stylesheet names each colour and the key above the drawing uses it, so
  // the two cannot disagree.
  var SHAPES = {
    person: { shape: 'ellipse', width: 18, height: 18 },
    event: { shape: 'diamond', width: 22, height: 22 },
    place: { shape: 'triangle', width: 20, height: 18 },
    organization: { shape: 'rectangle', width: 17, height: 17 },
    source: { shape: 'rectangle', width: 13, height: 20 },
    essay: { shape: 'round-tag', width: 20, height: 15 },
    other: { shape: 'hexagon', width: 18, height: 18 },
  };
  var ENTITY_NAMES = {
    person: 'Person',
    event: 'Event',
    place: 'Place',
    organization: 'Organization',
    source: 'Source',
    essay: 'Writing',
    artifact: 'Artifact',
  };
  /** How many sentences, or lines of one list, the panel shows. */
  var PANEL_LINES = 6;

  /** The group an item is shown and hidden with. */
  function groupOf(kind) {
    return Object.prototype.hasOwnProperty.call(SHAPES, kind) ? kind : 'other';
  }

  function colourOf(group) {
    return (
      getComputedStyle(container)
        .getPropertyValue('--kind-' + group)
        .trim() || '#5c5c5c'
    );
  }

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
    var nodes = cy.nodes(':visible');
    var box = nodes.boundingBox({
      includeEdges: false,
      includeLabels: false,
      includeOverlays: false,
    });
    // Titles hang outside the outermost nodes, so they are left room.
    var width = cy.width() / TEXT_ZOOM - 2 * PADDING - LABEL_WIDTH;
    var height = cy.height() / TEXT_ZOOM - 2 * PADDING - 50;
    var x = Math.min(Math.max(width / Math.max(box.w, 1), 1), 4);
    var y = Math.min(Math.max(height / Math.max(box.h, 1), 1), 4);

    nodes.positions(function (node) {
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
    var boxes = cy.nodes(':visible').map(function (node) {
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
   * Selecting an item writes its connections out in the panel, and the lists
   * above always carry the ones of this page.
   */
  function declutterEdgeLabels(cy) {
    cy.edges().removeClass('quiet');
    var taken = cy.nodes(':visible').map(function (node) {
      return node.boundingBox({ includeEdges: false, includeOverlays: false });
    });

    cy.edges('[relation = "asserted"]:visible').forEach(function (edge) {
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

  // --- What is drawn -------------------------------------------------------

  var filters = document.getElementById('graph-kinds');
  var boxes = filters ? Array.from(filters.querySelectorAll('input[type="checkbox"]')) : [];
  // Named together: a reading of the prose, off until asked for. Only an
  // administrator is sent these lines, so for anyone else the switch stays hidden.
  var togetherSwitch = document.getElementById('graph-together');
  var togetherBox = togetherSwitch ? togetherSwitch.querySelector('input') : null;

  function shownGroups() {
    var shown = {};
    boxes.forEach(function (box) {
      shown[box.value] = box.checked;
    });
    return shown;
  }

  /**
   * Shows the chosen kinds, one line for each statement, and nothing that has
   * come loose from the item the page is about.
   *
   * Two items joined by a recorded relationship are not joined a second time
   * by the text that says so; the panel still quotes it.
   */
  function chooseVisible(cy) {
    var shown = shownGroups();
    cy.batch(function () {
      cy.elements().removeClass('hidden');
      cy.nodes().forEach(function (node) {
        if (node.data('centre') !== 'yes' && shown[node.data('group')] === false) {
          node.addClass('hidden');
        }
      });

      if (!togetherBox || !togetherBox.checked) {
        cy.edges('[relation = "together"]').addClass('hidden');
      }

      var joined = {};
      ['asserted', 'mentioned'].forEach(function (relation) {
        var pairs = [];
        cy.edges('[relation = "' + relation + '"]').forEach(function (edge) {
          var pair = [edge.data('source'), edge.data('target')].sort().join(':');
          if (relation === 'mentioned' && joined[pair]) edge.addClass('hidden');
          if (relation === 'mentioned') joined[pair] = true;
          else pairs.push(pair);
        });
        pairs.forEach(function (pair) {
          joined[pair] = true;
        });
      });

      var kept = cy.nodes('[centre = "yes"]');
      var frontier = kept;
      while (frontier.length > 0) {
        // Not on through a shared source, which joins nobody: see graph-details.ts.
        frontier = frontier
          .connectedEdges()
          .filter(function (edge) {
            // Nor through being named together, which is not being connected:
            // those lines join items that are drawn and keep none of them there.
            if (edge.data('relation') === 'together') return false;
            return edge.data('relation') !== 'cited' || kept.contains(edge.source());
          })
          .not('.hidden')
          .connectedNodes()
          .not('.hidden')
          .difference(kept);
        kept = kept.union(frontier);
      }
      cy.nodes().difference(kept).addClass('hidden');
    });
    return cy.nodes().not('.hidden').length;
  }

  function arrange(cy) {
    var visible = cy.elements().not('.hidden');
    var nodes = visible.nodes();

    // More items need more room, or fitting them in shrinks the titles. Two or
    // three need far less, and a tall empty box under them reads as a fault.
    var height = nodes.length <= 3 ? 240 : Math.min(Math.max(420, 300 + nodes.length * 20), 760);
    container.style.height = height + 'px';
    cy.resize();

    // From the same start every time, so that hiding a kind and showing it
    // again brings the same drawing back.
    nodes.positions(function (node, index) {
      var angle = (2 * Math.PI * index) / nodes.length;
      return node.data('centre') === 'yes'
        ? { x: 0, y: 0 }
        : { x: 200 * Math.cos(angle), y: 200 * Math.sin(angle) };
    });
    visible
      .layout({ name: 'cose', animate: false, fit: false, padding: PADDING, nodeRepulsion: 6000 })
      .run();

    fillCanvas(cy);
    separate(cy);
    declutterEdgeLabels(cy);
    cy.fit(visible, PADDING);
    if (cy.zoom() > TEXT_ZOOM) {
      cy.zoom(TEXT_ZOOM);
      cy.center(visible);
    }
  }

  // --- The panel -----------------------------------------------------------
  //
  // Everything is written with textContent: titles and sentences are typed by
  // the operator and are never markup.

  var panel = document.getElementById('graph-panel');
  // The same choice as clicking on the drawing, for a reader without a pointer.
  var picker = document.getElementById('graph-item');

  function element(name, text, className) {
    var made = document.createElement(name);
    if (text) made.textContent = text;
    if (className) made.className = className;
    return made;
  }

  function link(text, href) {
    var made = element('a', text);
    made.href = href;
    return made;
  }

  /** A headed list, or nothing at all when there is nothing to put in it. */
  function section(heading, items) {
    if (items.length === 0) return;
    var list = element('ul');
    items.slice(0, PANEL_LINES).forEach(function (parts) {
      var item = element('li');
      item.append.apply(item, parts);
      list.append(item);
    });
    panel.append(element('h3', heading), list);
    if (items.length > PANEL_LINES) {
      panel.append(element('p', 'and ' + (items.length - PANEL_LINES) + ' more', 'muted small'));
    }
  }

  /** The other end's connections to the centre are what the page is about. */
  function centreFirst(edges) {
    function rank(edge) {
      return edge.connectedNodes('[centre = "yes"]').length > 0 ? 0 : 1;
    }
    return edges.toArray().sort(function (a, b) {
      return rank(a) - rank(b);
    });
  }

  function cites(pages) {
    return pages.length > 0 ? ', cites ' + pages.join('; ') : ', no page given';
  }

  function describe(cy, node) {
    if (!panel) return;
    panel.replaceChildren();

    var kind = node.data('kind');
    var facts = [ENTITY_NAMES[kind] || kind, node.data('dateLabel'), node.data('place')];
    panel.append(
      element('p', facts.filter(Boolean).join(' · '), 'muted small'),
      element('h2', node.data('title')),
    );

    // Above the lists, where a long one cannot push them out of sight.
    if (node.data('centre') !== 'yes') {
      var actions = element('p', '', 'graph-panel-actions');
      actions.append(link('Open page', node.data('href')));
      if (node.data('hasGraph')) {
        actions.append(
          link(
            'Center the graph here',
            node.data('href') +
              (cy.data('year') && kind !== 'essay' ? '?year=' + cy.data('year') : '') +
              '#connections',
          ),
        );
      }
      panel.append(actions);
    }

    section(
      'Connections',
      centreFirst(node.connectedEdges('[relation = "asserted"]')).map(function (edge) {
        return [
          edge.source().data('title') + ' ',
          element('em', edge.data('label')),
          ' ' + edge.target().data('title'),
        ];
      }),
    );

    // A piece of writing is listed under each item it names, below, unless the
    // graph is its own: then its sentence is why the item is here.
    var quoted = {};
    section(
      'Where one names the other',
      centreFirst(node.connectedEdges('[relation = "mentioned"]'))
        .filter(function (edge) {
          // One sentence can name several items, and is quoted once.
          var sentence = edge.data('source') + ':' + (edge.data('context') || edge.data('href'));
          var from = edge.source();
          var quotable =
            from.data('kind') !== 'essay' || (from.data('centre') === 'yes' && !from.same(node));
          var wanted = quotable && edge.data('href') && !quoted[sentence];
          quoted[sentence] = true;
          return wanted;
        })
        .map(function (edge) {
          var where = element('span', '', 'muted small');
          where.append(
            'In ',
            link(
              edge.source().same(node) ? 'this entry' : edge.source().data('title'),
              edge.data('href'),
            ),
          );
          // A visitor gets the link without the sentence; see graph-details.ts.
          return edge.data('context') ? [element('q', edge.data('context')), where] : [where];
        }),
    );
    if (togetherBox && togetherBox.checked) {
      section(
        'Named in the same paragraph as',
        node
          .connectedEdges('[relation = "together"]')
          .toArray()
          .sort(function (a, b) {
            return b.data('paragraphs') - a.data('paragraphs');
          })
          .map(function (edge) {
            var other = edge.source().same(node) ? edge.target() : edge.source();
            var count = edge.data('paragraphs');
            return [
              link(other.data('title'), other.data('href')),
              element(
                'span',
                ', ' + count + ' paragraph' + (count === 1 ? '' : 's'),
                'muted small',
              ),
            ];
          }),
      );
    }

    if (kind === 'essay') {
      section(
        'Names',
        node
          .outgoers('edge[relation = "mentioned"]')
          .toArray()
          .map(function (edge) {
            return [link(edge.target().data('title'), edge.target().data('href'))];
          }),
      );
    }

    if (kind === 'source') {
      section(
        'Cited in',
        node
          .connectedEdges('[relation = "cited"]')
          .toArray()
          .map(function (edge) {
            var citing = edge.source();
            return [link(citing.data('title'), citing.data('href')), cites(edge.data('pages'))];
          }),
      );
    } else {
      var cited = node.connectedEdges('[relation = "cited"]').toArray();
      section(
        'Sources cited here',
        cited.map(function (edge) {
          var source = edge.target();
          return [link(source.data('name'), source.data('href')), cites(edge.data('pages'))];
        }),
      );
      var others = node.data('otherSources');
      section(
        'Also cited here, not on the graph',
        others.map(function (source) {
          return [link(source.label, source.href), cites(source.pages)];
        }),
      );
      if (cited.length + others.length === 0) {
        panel.append(element('h3', 'Sources cited here'), element('p', 'None yet.', 'muted'));
      }
    }

    section(
      'Used in',
      node.data('writing').map(function (use) {
        return [link(use.title, use.href)];
      }),
    );
  }

  /** Offers what is drawn, by name. */
  function fillPicker(cy) {
    if (!picker) return;
    var options = cy
      .nodes()
      .not('.hidden')
      .toArray()
      .sort(function (a, b) {
        return a.data('name').localeCompare(b.data('name'));
      })
      .map(function (node) {
        var option = element('option', node.data('name'));
        option.value = node.id();
        return option;
      });
    var none = element('option', 'Choose an item');
    none.value = '';
    picker.replaceChildren.apply(picker, [none].concat(options));
  }

  function select(cy, node) {
    cy.elements().removeClass('faded pointed chosen');
    if (picker) picker.value = node ? node.id() : '';
    if (!node) {
      if (panel) {
        panel.replaceChildren(element('p', 'Select an item to see how it is connected.', 'muted'));
      }
      return;
    }
    var near = node.closedNeighborhood().not('.hidden');
    cy.elements().difference(near).addClass('faded');
    near.edges().addClass('pointed');
    node.addClass('chosen');
    describe(cy, node);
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
        // An empty framed box above that sentence read as a drawing that had
        // failed to load.
        container.hidden = true;
        return;
      }

      var elements = [];

      graph.nodes.forEach(function (node) {
        elements.push({
          data: {
            id: String(node.id),
            label: shorten(node.label),
            // A source goes by its author and year in the panel too.
            name: node.label,
            title: node.title,
            href: node.href,
            kind: node.kind,
            group: groupOf(node.kind),
            hasGraph: node.hasGraph,
            dateLabel: node.dateLabel,
            place: node.place,
            otherSources: node.otherSources,
            writing: node.writing,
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
            context: edge.context,
            href: edge.href,
            pages: edge.pages,
            paragraphs: edge.paragraphs || 0,
          },
        });
      });

      // Only the kinds that are here can be shown or hidden.
      var present = {};
      graph.nodes.forEach(function (node) {
        if (node.distance > 0) present[groupOf(node.kind)] = true;
      });
      boxes.forEach(function (box) {
        box.closest('label').hidden = !present[box.value];
      });

      // Cytoscape injects a <style> element setting its container to
      // `position: relative` unless an element with this id already exists.
      // The CSP refuses that element and logs a violation on every page with
      // a graph; site.css already gives `.graph-canvas` the rule.
      var CYTOSCAPE_STYLESHEET = '__________cytoscape_stylesheet';
      if (!document.getElementById(CYTOSCAPE_STYLESHEET)) {
        var marker = document.createElement('meta');
        marker.id = CYTOSCAPE_STYLESHEET;
        document.head.appendChild(marker);
      }

      var cy = window.cytoscape({
        container: container,
        elements: elements,
        data: { year: graph.year },
        style: [
          {
            selector: 'node',
            style: {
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
            },
          },
        ]
          .concat(
            Object.keys(SHAPES).map(function (group) {
              return {
                selector: 'node[group = "' + group + '"]',
                style: Object.assign({ 'background-color': colourOf(group) }, SHAPES[group]),
              };
            }),
          )
          .concat([
            {
              selector: 'node[centre = "yes"]',
              style: { width: 28, height: 28, 'font-weight': 'bold' },
            },
            {
              selector: 'edge',
              style: {
                width: 1.5,
                'line-color': '#c9c4ba',
                'target-arrow-color': '#c9c4ba',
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
              // Mentions and citations are read from the text; relationships were
              // asserted. They are drawn differently because they mean
              // different things, and the line says which, so the word is left off.
              selector: 'edge[relation = "mentioned"]',
              style: { 'line-style': 'dashed', label: '' },
            },
            {
              selector: 'edge[relation = "cited"]',
              style: { 'line-style': 'dotted', 'target-arrow-shape': 'none', label: '' },
            },
            {
              // Thicker the more paragraphs name both; no arrow, because a
              // paragraph naming two items points from neither to the other.
              selector: 'edge[relation = "together"]',
              style: {
                'line-style': 'dashed',
                'line-dash-pattern': [2, 4],
                'line-color': '#7a2e2e',
                'target-arrow-shape': 'none',
                width: 'mapData(paragraphs, 1, 10, 1, 4)',
                label: '',
              },
            },
            { selector: 'edge.quiet', style: { label: '' } },
            {
              selector: 'edge.pointed',
              style: { width: 2, 'line-color': '#1a1a1a', 'target-arrow-color': '#1a1a1a' },
            },
            {
              selector: 'node.chosen',
              style: { 'border-width': 3, 'border-color': '#1a1a1a' },
            },
            { selector: '.faded', style: { opacity: 0.4 } },
            { selector: '.hidden', style: { display: 'none' } },
          ]),
        layout: { name: 'preset' },
        minZoom: 0.2,
        maxZoom: 2.5,
      });

      var total = graph.nodes.length;

      function draw() {
        var visible = chooseVisible(cy);
        var chosen = cy.nodes('.chosen').not('.hidden');
        fillPicker(cy);
        select(cy, chosen.length > 0 ? chosen[0] : null);
        arrange(cy);
        var hidden = total - visible;
        say(
          visible -
            1 +
            ' connected item' +
            (visible === 2 ? '' : 's') +
            (graph.truncated || graph.sourcesTruncated ? ' (showing the closest ones)' : '') +
            '.' +
            (hidden > 0 ? ' ' + hidden + ' more with every kind shown.' : ''),
        );
      }

      // Pieces of writing name nearly everything, so they start switched off,
      // unless they are all that connects this item to anything.
      if (chooseVisible(cy) === 1) {
        boxes.forEach(function (box) {
          box.checked = true;
        });
      }
      if (filters) {
        filters.hidden = false;
        filters.addEventListener('change', draw);
      }
      if (togetherSwitch && cy.edges('[relation = "together"]').length > 0) {
        togetherSwitch.hidden = false;
        togetherBox.addEventListener('change', draw);
      }
      if (panel) panel.hidden = false;
      container.parentElement.classList.add('has-panel');
      draw();

      if (picker) {
        picker.closest('p').hidden = false;
        picker.addEventListener('change', function () {
          select(cy, picker.value ? cy.getElementById(picker.value) : null);
        });
      }
      cy.on('tap', function (event) {
        select(cy, event.target === cy || event.target.isEdge() ? null : event.target);
      });
    })
    .catch(function (error) {
      say(error.message);
    });
})();
