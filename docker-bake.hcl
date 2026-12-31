group "default" {
  targets = ["duavia-js"]
}

variable "CONNECTOR" {
  default = "go"
}

target "native-engine" {
  context = "core"
  dockerfile = "deploy/Dockerfile"
  target = "native-engine"
  args = { CONNECTOR = CONNECTOR }
}

target "native-js" {
  context = "."
  contexts = { native-engine = "target:native-engine" }
  target = "native-js"
  tags = ["duavia-js:${CONNECTOR}"]
  output = ["type=docker"]
}

target "engine" {
  context = "core"
  dockerfile = "deploy/Dockerfile"
  target = "engine"
}

target "duavia-js" {
  context = "."
  contexts = { engine = "target:engine" }
  tags = ["duavia-js:local"]
  output = ["type=docker"]
}
