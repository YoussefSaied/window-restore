#!/usr/bin/python3
from pathlib import Path
import json
import sys
import xml.etree.ElementTree as ET
from zipfile import ZipFile, ZIP_DEFLATED


def build(output):
    directory = Path(__file__).resolve().parent
    manifest = json.loads((directory / 'package.json').read_text())
    namespace = 'http://schemas.microsoft.com/developer/vsx-schema/2011'
    ET.register_namespace('', namespace)
    package = ET.Element(f'{{{namespace}}}PackageManifest', Version='2.0.0')
    metadata = ET.SubElement(package, 'Metadata')
    ET.SubElement(metadata, 'Identity', Language='en-US', Id=manifest['name'],
                  Version=manifest['version'], Publisher=manifest['publisher'])
    ET.SubElement(metadata, 'DisplayName').text = manifest['displayName']
    ET.SubElement(metadata, 'Description').text = manifest['description']
    properties = ET.SubElement(metadata, 'Properties')
    ET.SubElement(properties, 'Property', Id='Microsoft.VisualStudio.Code.Engine',
                  Value=manifest['engines']['vscode'])
    targets = ET.SubElement(package, 'Installation')
    ET.SubElement(targets, 'InstallationTarget', Id='Microsoft.VisualStudio.Code')
    assets = ET.SubElement(package, 'Assets')
    ET.SubElement(assets, 'Asset', Type='Microsoft.VisualStudio.Code.Manifest',
                  Path='extension/package.json', Addressable='true')
    ET.SubElement(assets, 'Asset', Type='Microsoft.VisualStudio.Services.Content.License',
                  Path='extension/LICENSE', Addressable='true')
    types = """<?xml version="1.0" encoding="utf-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="json" ContentType="application/json"/>
  <Default Extension="js" ContentType="application/javascript"/>
  <Default Extension="vsixmanifest" ContentType="text/xml"/>
  <Override PartName="/extension/LICENSE" ContentType="text/plain"/>
</Types>"""
    with ZipFile(output, 'w', ZIP_DEFLATED) as bundle:
        bundle.writestr('[Content_Types].xml', types)
        bundle.writestr('extension.vsixmanifest', ET.tostring(package, encoding='utf-8'))
        for name in ('package.json', 'extension.js'):
            bundle.write(directory / name, f'extension/{name}')
        bundle.write(directory.parent / 'LICENSE', 'extension/LICENSE')


if __name__ == '__main__':
    build(sys.argv[1])
