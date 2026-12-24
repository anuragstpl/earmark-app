#!/usr/bin/env ruby
# Adds Google's ads SDK and src-tauri/ios-native to the generated Xcode project.
# Run after `tauri ios init`, then regenerate with xcodegen:
#
#   npm run ios:init
#
require 'yaml'

path = ARGV[0] || File.join(__dir__, '..', 'src-tauri', 'gen', 'apple', 'project.yml')
spec = YAML.load_file(path)

spec['packages'] ||= {}
spec['packages']['GoogleMobileAds'] = {
  'url' => 'https://github.com/googleads/swift-package-manager-google-mobile-ads.git',
  'from' => '12.0.0'
}

name, target = spec['targets'].find { |_, t| t['type'] == 'application' }
abort "no application target in #{path}" unless target

target['sources'] ||= []
native = '../../ios-native'
unless target['sources'].any? { |s| (s.is_a?(Hash) ? s['path'] : s) == native }
  target['sources'] << { 'path' => native }
end

target['dependencies'] ||= []
dep = { 'package' => 'GoogleMobileAds' }
target['dependencies'] << dep unless target['dependencies'].include?(dep)

File.write(path, spec.to_yaml)
puts "GoogleMobileAds and ios-native added to #{name}"
