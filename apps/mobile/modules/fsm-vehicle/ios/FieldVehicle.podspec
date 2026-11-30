Pod::Spec.new do |s|
  s.name = 'FieldVehicle'
  s.version = '1.0.0'
  s.summary = 'Fieldwork vehicle display and native field actions'
  s.author = 'Fieldwork'
  s.homepage = 'https://github.com/ryanodum/reimagined-journey'
  s.license = { :type => 'Proprietary' }
  s.source = { :git => 'https://github.com/ryanodum/reimagined-journey.git' }
  s.platform = :ios, '16.0'
  s.static_framework = true
  s.dependency 'ExpoModulesCore'
  s.frameworks = 'CarPlay','Security','UIKit'
  s.source_files = '*.swift'
  s.pod_target_xcconfig = { 'DEFINES_MODULE' => 'YES' }
end
