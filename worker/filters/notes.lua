--[[
Leaves out footnotes with nothing in them.

The Note button puts an empty note in the text to be filled in. The page gives
one no number, so the document must not either. It is done here because only
Pandoc knows which of them it read as notes and which are part of a sample of
code.
]]

-- What the page's own test for an empty note trims, besides plain spaces.
local SPACES = {
  [0x09] = true, [0x0A] = true, [0x0B] = true, [0x0C] = true, [0x0D] = true,
  [0x20] = true, [0xA0] = true, [0x1680] = true, [0x2028] = true, [0x2029] = true,
  [0x202F] = true, [0x205F] = true, [0x3000] = true, [0xFEFF] = true,
}
for code = 0x2000, 0x200A do
  SPACES[code] = true
end

-- What each kind of file can print of raw markup. Markdown keeps all of it.
local PRINTS = {
  html = { html = true, html4 = true, html5 = true },
  docx = { openxml = true },
  latex = { tex = true, latex = true },
}
local WRITER = FORMAT:match("^html") and "html" or FORMAT:match("^%a+")

local function is_empty(note)
  local empty = true
  local function keep()
    empty = false
  end
  -- Markup for another format is not printed, so a note of it says nothing.
  local function keep_raw(raw)
    local prints = PRINTS[WRITER]
    -- A comment is in the file and not on the page.
    local comment = WRITER == "html" and not raw.text:gsub("<!%-%-.-%-%->", ""):match("%S")
    if (prints == nil or prints[raw.format]) and not comment then
      empty = false
    end
  end
  pandoc.Div(note.content):walk({
    Str = function(text)
      for _, code in utf8.codes(text.text) do
        if not SPACES[code] then
          empty = false
        end
      end
    end,
    Cite = keep,
    Code = keep,
    CodeBlock = keep,
    Image = keep,
    Math = keep,
    Quoted = keep,
    RawBlock = keep_raw,
    RawInline = keep_raw,
  })
  return empty
end

-- Pandoc numbered the citations while reading, empty notes included, and
-- "Ionescu, 45" after a citation of the same work depends on those numbers.
local number = 0

local function numbered(cite)
  for _, citation in ipairs(cite.citations) do
    citation.note_num = number
  end
  return cite
end

return {
  -- First and on its own, because one can stand inside another note.
  {
    Note = function(note)
      if is_empty(note) then
        return {}
      end
    end,
  },
  {
    traverse = "topdown",
    Note = function(note)
      number = number + 1
      return note:walk({ Cite = numbered }), false
    end,
    Cite = function(cite)
      number = number + 1
      return numbered(cite), false
    end,
  },
}
