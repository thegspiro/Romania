--[[
Puts uploaded images into a compiled document.

The prose names an image by its address on the site, which Pandoc would look
for on this container's disk: Word output fails outright, and any other path
would read whatever file is there. This filter replaces each address with the
local copy the job fetched. It decides nothing about who may see an image --
the web application listed the permitted ones, and one that is not listed is
replaced by its description. An image on another website is left alone.
]]

local handle = assert(io.open(os.getenv("DSP_IMAGE_MAP"), "r"))
local images = pandoc.json.decode(handle:read("a"), false)
handle:close()

local function is_remote(src)
  return src:match("^https?://") ~= nil
end

local function resolve(image)
  local replacement = images[image.src]
  if replacement ~= nil then
    image.src = replacement
    return image
  end
  if is_remote(image.src) then
    return nil
  end
  return image.caption
end

return {
  {
    -- A figure repeats the description as its caption, so one whose image is
    -- not available becomes that caption alone. Runs before the images change.
    Figure = function(figure)
      local missing = false
      figure:walk({
        Image = function(image)
          if images[image.src] == nil and not is_remote(image.src) then
            missing = true
          end
        end,
      })
      if missing then
        return figure.caption.long
      end
    end,
  },
  { Image = resolve },
}
