--[[
Gives each part of a document what it needs in the format being made.

The web application decided what is in the document and in what order, and
marked where each part begins with an empty block (`partMarker` in
document-parts.ts). This turns those into title pages, contents lists, page
breaks and page numbering. It adds and removes nothing the author wrote.

A document with no markers was staged before there were any and passes through.
]]

local is_latex = FORMAT == "latex"
local is_word = FORMAT == "docx"
local is_html = FORMAT:match("^html") ~= nil

local WORD_BREAK = '<w:p><w:r><w:br w:type="page"/></w:r></w:p>'

-- Where a committee copy's page numbers start again. word_layout.py looks for
-- exactly this and puts a section break in its place.
local WORD_MAIN_STARTS = '<w:p><w:pPr><w:pStyle w:val="DspMainStarts"/></w:pPr></w:p>'

local function tex(code)
  return pandoc.RawBlock("latex", code)
end

local function tex_inline(code)
  return pandoc.RawInline("latex", code)
end

local function word(code)
  return pandoc.RawBlock("openxml", code)
end

local function has_text(content)
  return pandoc.utils.stringify(content):match("%S") ~= nil
end

-- A list Word fills in when the file is opened, which is when it knows the
-- page numbers.
local function word_field(code)
  return word(
    '<w:p><w:r><w:fldChar w:fldCharType="begin" w:dirty="true"/></w:r>'
      .. '<w:r><w:instrText xml:space="preserve">' .. code .. "</w:instrText></w:r>"
      .. '<w:r><w:fldChar w:fldCharType="separate"/></w:r>'
      .. "<w:r><w:t>Right-click here and choose Update Field to fill in this list.</w:t></w:r>"
      .. '<w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>'
  )
end

-- A heading that is not itself an entry in the contents.
local function list_heading(text)
  if is_word then
    return pandoc.Div({ pandoc.Para(text) }, { ["custom-style"] = "TOC Heading" })
  end
  return pandoc.Header(1, text, pandoc.Attr("", { "unnumbered", "unlisted" }))
end

local function append(list, more)
  for _, block in ipairs(more) do
    list:insert(block)
  end
end

local function is_line(block, class)
  return block.t == "Div" and block.classes:includes("dsp-line") and block.classes:includes(class)
end

-- Splits the document at its markers.
local function split(blocks)
  local groups = { { name = "", blocks = pandoc.List() } }
  for _, block in ipairs(blocks) do
    if block.t == "Div" and block.classes:includes("dsp-part") then
      table.insert(groups, {
        name = block.attributes.name,
        number = tonumber(block.attributes.number),
        blocks = pandoc.List(),
      })
    else
      groups[#groups].blocks:insert(block)
    end
  end
  return groups
end

-- What the lists of tables and figures would hold.
local function captions(blocks)
  local found = { Table = pandoc.List(), Figure = pandoc.List() }
  local function collect(element)
    if has_text(element.caption.long) then
      found[element.t]:insert(pandoc.utils.blocks_to_inlines(element.caption.long))
    end
  end
  pandoc.Pandoc(blocks):walk({ Table = collect, Figure = collect })
  return found
end

-- The lines of a title or approval page, in the format's own way.
local function centred_page(group, class)
  if is_word then
    return group.blocks
  end
  if is_html then
    return { pandoc.Div(group.blocks, { class = class }) }
  end

  local out = pandoc.List()
  for _, block in ipairs(group.blocks) do
    if not (block.t == "Div" and block.classes:includes("dsp-line")) then
      out:insert(block)
    elseif not is_latex then
      append(out, block.content)
    else
      local line = pandoc.List(block.content[1].content)
      if is_line(block, "title") then
        line:insert(1, tex_inline("{\\LARGE\\bfseries "))
        line:insert(tex_inline("\\par}\\vspace{12pt}"))
      elseif is_line(block, "subtitle") then
        line:insert(1, tex_inline("{\\Large "))
        line:insert(tex_inline("\\par}"))
      elseif is_line(block, "signature") then
        line:insert(1, tex_inline("\\vspace{42pt}\\rule{4in}{0.4pt}\\\\ "))
      elseif is_line(block, "author") then
        line:insert(1, tex_inline("\\vspace{24pt}"))
      end
      out:insert(pandoc.Para(line))
    end
  end
  return out
end

local function signature_lines(blocks)
  if not is_word then
    return blocks
  end
  local out = pandoc.List()
  for _, block in ipairs(blocks) do
    if is_line(block, "signature") then
      out:insert(pandoc.Para(pandoc.Str(string.rep("_", 45))))
    end
    out:insert(block)
  end
  return out
end

local function centre_in_tex(blocks, above, below)
  local out = pandoc.List({ tex("\\begin{center}\\begin{singlespace}" .. above) })
  append(out, blocks)
  out:insert(tex(below .. "\\end{singlespace}\\end{center}"))
  return out
end

local function without_numbers(blocks)
  return pandoc.Blocks(blocks):walk({
    Header = function(header)
      if not header.classes:includes("unnumbered") then
        header.classes:insert("unnumbered")
        return header
      end
    end,
  })
end

-- Each chapter of a Word file starts a page. TeX does this by itself.
local function break_chapters(blocks)
  if not is_word then
    return blocks
  end
  local out = pandoc.List()
  for index, block in ipairs(blocks) do
    if index > 1 and block.t == "Header" and block.level == 1 then
      out:insert(word(WORD_BREAK))
    end
    out:insert(block)
  end
  return out
end

local function list_of(kind, title, found, tex_command, word_style)
  local entries = found[kind]
  if #entries == 0 then
    return {}
  end
  if is_latex then
    return {
      tex("\\cleardoublepage\\phantomsection\\addcontentsline{toc}{chapter}{" .. title .. "}"),
      tex("{\\dspquiet\\begin{singlespace}" .. tex_command .. "\\end{singlespace}}"),
    }
  end
  if is_word then
    return { list_heading(title), word_field('TOC \\h \\z \\t "' .. word_style .. ',1"') }
  end
  return {
    pandoc.Header(1, title, pandoc.Attr("", { "unnumbered" })),
    pandoc.OrderedList(entries:map(function(caption)
      return { pandoc.Plain(caption) }
    end)),
  }
end

local function contents(all, numbered)
  if is_latex then
    return { tex("{\\dspquiet\\begin{singlespace}\\tableofcontents\\end{singlespace}}") }
  end
  if is_word then
    return { list_heading("Contents"), word_field('TOC \\o "1-3" \\h \\z \\u') }
  end
  local sections = pandoc.structure.make_sections(all, { number_sections = numbered })
  return {
    list_heading("Contents"),
    pandoc.structure.table_of_contents(sections, { toc_depth = 3 }),
  }
end

local function lay_out(group, context)
  local name = group.name
  if name == "" then
    return group.blocks
  elseif name == "title_page" then
    if is_latex then
      local out = pandoc.List({ tex("\\begin{titlepage}\\dspquiet\\vspace*{1.5in}") })
      append(out, centre_in_tex(centred_page(group), "", ""))
      -- It counts as page i without saying so.
      out:insert(tex("\\end{titlepage}\\setcounter{page}{2}"))
      return out
    end
    return centred_page(group, "dsp-title-page")
  elseif name == "copyright" then
    if is_latex then
      local out = pandoc.List({ tex("\\clearpage{\\dspquiet\\vspace*{\\fill}") })
      append(out, centre_in_tex(group.blocks, "", ""))
      out:insert(tex("\\vspace*{\\fill}\\clearpage}"))
      return out
    end
    return centred_page(group, "dsp-copyright")
  elseif name == "committee" then
    if is_latex then
      local out = pandoc.List({ tex("\\clearpage{\\dspquiet") })
      append(out, centre_in_tex(centred_page(group), "", ""))
      out:insert(tex("\\clearpage}"))
      return out
    end
    return centred_page({ blocks = signature_lines(group.blocks) }, "dsp-committee")
  elseif name == "dedication" then
    if is_latex then
      local out = pandoc.List({ tex("\\clearpage\\vspace*{2in}\\begin{center}") })
      append(out, group.blocks)
      out:insert(tex("\\end{center}\\clearpage"))
      return out
    end
    return centred_page(group, "dsp-dedication")
  elseif name == "contents" then
    return contents(context.all, context.numbered)
  elseif name == "tables" then
    return list_of("Table", "List of Tables", context.captions, "\\listoftables", "Table Caption")
  elseif name == "figures" then
    return list_of(
      "Figure", "List of Figures", context.captions, "\\listoffigures", "Image Caption"
    )
  elseif name == "main" then
    local out = pandoc.List()
    if is_latex then
      -- Clearing the page first, or the last page before it changes too.
      out:insert(tex("\\clearpage\\pagenumbering{arabic}"))
      if group.number ~= nil and group.number > 1 then
        out:insert(tex("\\setcounter{chapter}{" .. (group.number - 1) .. "}"))
      end
    end
    append(out, break_chapters(group.blocks))
    return out
  end
  return break_chapters(group.blocks)
end

local function meta_text(value)
  return value ~= nil and pandoc.utils.stringify(value) or ""
end

-- The marks an author left themselves, which only an editing copy still has.
local function mark(span)
  if not (is_latex and span.classes:includes("dsp-mark")) then
    return nil
  end
  local command = span.classes:includes("dsp-source-needed") and "\\dspmarksource{"
    or "\\dspmarkother{"
  local content = pandoc.List(span.content)
  content:insert(1, tex_inline(command))
  content:insert(tex_inline("}"))
  return content
end

function Pandoc(doc)
  local groups = split(doc.blocks)
  local out = pandoc.List()

  if is_latex then
    local head = pandoc.Pandoc({ pandoc.Plain({ pandoc.Str(meta_text(doc.meta["running-head"])) }) })
    out:insert(tex("\\renewcommand{\\dsprunninghead}{" .. pandoc.write(head, "latex") .. "}"))
  end

  for _, group in ipairs(groups) do
    if group.name ~= "main" and group.name ~= "" then
      group.blocks = without_numbers(group.blocks)
    end
  end

  local all = pandoc.List()
  for _, group in ipairs(groups) do
    append(all, group.blocks)
  end
  local context = {
    all = all,
    captions = captions(all),
    numbered = doc.meta.numbersections == true,
  }

  local before_main = is_latex and #groups > 1 and groups[2].name ~= "main"
  if before_main then
    out:insert(tex("\\pagenumbering{roman}"))
  end

  local started = false
  for _, group in ipairs(groups) do
    local blocks = lay_out(group, context)
    if #blocks > 0 then
      if is_word and started then
        local is_section = group.name == "main" and doc.meta["word-sections"] ~= nil
        out:insert(word(is_section and WORD_MAIN_STARTS or WORD_BREAK))
      end
      append(out, blocks)
      started = true
    end
  end

  doc.blocks = out
  -- Paths on this machine and settings for this filter, which a Markdown file
  -- would otherwise print at its top.
  if FORMAT:match("^markdown") then
    doc.meta.title, doc.meta.author = doc.meta.pagetitle, doc.meta["author-meta"]
    for _, name in ipairs({
      "bibliography", "csl", "running-head", "pagetitle", "title-meta", "author-meta",
    }) do
      doc.meta[name] = nil
    end
  end
  return doc:walk({ Span = mark })
end
