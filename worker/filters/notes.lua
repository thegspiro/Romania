--[[
Leaves out footnotes with nothing in them.

The Note button puts an empty note in the text to be filled in. The page gives
one no number, so the document must not either. It is done here because only
Pandoc knows which of them it read as notes and which are part of a sample of
code.
]]

return {
  {
    Note = function(note)
      local is_empty = pandoc.utils.stringify(note.content):match("^%s*$") ~= nil
      note:walk({
        Image = function()
          is_empty = false
        end,
        Math = function()
          is_empty = false
        end,
      })
      if is_empty then
        return {}
      end
    end,
  },
}
